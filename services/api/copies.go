package main

import (
	"cmp"
	"context"
	_ "embed"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/nodd"
)

// detectionCopyWindow is the longest time between two records of one
// observation. detection_copy_window() in the database has the same value.
const detectionCopyWindow = 4 * time.Minute

// Possible pairs can form a chain. One satellite sees a place for a few
// minutes in a pass, so a chain never reaches the next pass.
const detectionCopyReach = time.Hour

// fireMapSource marks a receipt for a record of the public Fire Map.
const fireMapSource = "fire_map"

//go:embed copies_nodes.sql
var copyNodesSQL string

//go:embed copies_edges.sql
var copyEdgesSQL string

// copyRecord is a stored record. root is the first record of its
// observation, and is zero when the record has no link.
type copyRecord struct {
	id         int64
	observedAt time.Time
	source     string
	product    string
	sourceKey  string
	runID      *int64
	root       int64
}

type copyEdge struct {
	firms, noaa  int64
	distanceM    float64
	sameReadings bool
	gapSeconds   float64
}

type copyGraph struct {
	records map[int64]copyRecord
	edges   []copyEdge
}

func (r copyRecord) rootID() int64 {
	if r.root == 0 {
		return r.id
	}
	return r.root
}

func loadCopyGraph(ctx context.Context, tx pgx.Tx, ids []int64, times []time.Time) (copyGraph, error) {
	graph := copyGraph{records: make(map[int64]copyRecord)}
	if len(ids) == 0 {
		return graph, nil
	}
	first, last := slices.MinFunc(times, time.Time.Compare), slices.MaxFunc(times, time.Time.Compare)
	first, last = first.Add(-detectionCopyReach), last.Add(detectionCopyReach)
	// A plan for unknown times reads the time index of a whole pass for each record.
	if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = force_custom_plan"); err != nil {
		return graph, err
	}
	rows, err := tx.Query(ctx, copyNodesSQL, ids, times, first, last)
	if err != nil {
		return graph, err
	}
	var firmsIDs []int64
	var firmsTimes []time.Time
	var record copyRecord
	var root *int64
	_, err = pgx.ForEachRow(rows, []any{&record.id, &record.observedAt, &record.source, &record.product,
		&record.sourceKey, &record.runID, &root}, func() error {
		record.root = 0
		if root != nil {
			record.root = *root
		}
		graph.records[record.id] = record
		if record.source == firms.Source {
			firmsIDs, firmsTimes = append(firmsIDs, record.id), append(firmsTimes, record.observedAt)
		}
		return nil
	})
	if err != nil {
		return graph, err
	}
	rows, err = tx.Query(ctx, copyEdgesSQL, firmsIDs, firmsTimes, first, last)
	if err != nil {
		return graph, err
	}
	graph.edges, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (edge copyEdge, err error) {
		err = row.Scan(&edge.firms, &edge.noaa, &edge.distanceM, &edge.sameReadings, &edge.gapSeconds)
		return edge, err
	})
	return graph, err
}

// units returns, for each FIRMS record, the FIRMS records of its observation:
// the record, and its near-real-time or standard record from the same minute.
func (g copyGraph) units() map[int64][]int64 {
	type key struct {
		root int64
		at   int64
	}
	groups := make(map[key][]int64)
	for id, record := range g.records {
		if record.source == firms.Source {
			k := key{record.rootID(), record.observedAt.UnixMicro()}
			groups[k] = append(groups[k], id)
		}
	}
	units := make(map[int64][]int64)
	for _, members := range groups {
		products := make(map[string]bool)
		for _, id := range members {
			products[g.records[id].product] = true
		}
		for _, id := range members {
			units[id] = []int64{id}
			if len(products) == len(members) {
				units[id] = members
			}
		}
	}
	return units
}

// pairs gives each record at most one partner. Equal readings come first, then
// the shortest distance. The order of the edges and of the record IDs has no
// effect, so the pairs do not depend on which record arrived first.
//
// A FIRMS near-real-time record and its standard record from the same minute
// act as one record. A NOAA record takes one record of each FIRMS product.
// Records that keep already pairs stay as they are.
func (g copyGraph) pairs(keep map[int64]int64) map[int64]int64 {
	units := g.units()
	type slot struct {
		noaa    int64
		product string
	}
	taken := make(map[slot]bool)
	result := make(map[int64]int64)
	accept := func(firmsID, noaaID int64) {
		for _, id := range units[firmsID] {
			result[id] = noaaID
			taken[slot{noaaID, g.records[id].product}] = true
		}
	}
	for firmsID, noaaID := range keep {
		accept(firmsID, noaaID)
	}
	edges := slices.Clone(g.edges)
	slices.SortFunc(edges, func(a, b copyEdge) int {
		if a.sameReadings != b.sameReadings {
			if a.sameReadings {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.distanceM, b.distanceM), cmp.Compare(a.gapSeconds, b.gapSeconds),
			cmp.Compare(g.records[a.noaa].sourceKey, g.records[b.noaa].sourceKey),
			g.records[a.noaa].observedAt.Compare(g.records[b.noaa].observedAt),
			cmp.Compare(g.records[a.firms].sourceKey, g.records[b.firms].sourceKey),
			g.records[a.firms].observedAt.Compare(g.records[b.firms].observedAt))
	})
	for _, edge := range edges {
		free := result[edge.firms] == 0
		for _, id := range units[edge.firms] {
			free = free && result[id] == 0 && !taken[slot{edge.noaa, g.records[id].product}]
		}
		if free {
			accept(edge.firms, edge.noaa)
		}
	}
	return result
}

// currentPairs returns the pairs that the stored links describe.
func (g copyGraph) currentPairs() map[int64]int64 {
	noaa := make(map[int64]int64)
	for id, record := range g.records {
		if record.source == nodd.Source {
			noaa[record.rootID()] = id
		}
	}
	result := make(map[int64]int64)
	for id, record := range g.records {
		if partner := noaa[record.rootID()]; record.source == firms.Source && partner != 0 {
			result[id] = partner
		}
	}
	return result
}

// roots returns the first record of each observation after a change of pairs.
// A first record keeps its place, because workspace matches and the public
// hotspot ID belong to it. A record without a root here is its own root.
func (g copyGraph) roots(pairs map[int64]int64) map[int64]int64 {
	units := g.units()
	groups := make(map[int64][]int64)
	for id, record := range g.records {
		switch record.source {
		case nodd.Source:
			groups[id] = append(groups[id], id)
		case firms.Source:
			if partner := pairs[id]; partner != 0 {
				groups[partner] = append(groups[partner], id)
				continue
			}
			// The two FIRMS records stay together without a NOAA record.
			group := slices.Min(units[id])
			groups[group] = append(groups[group], id)
		}
	}
	result := make(map[int64]int64)
	for _, members := range groups {
		slices.SortFunc(members, func(a, b int64) int {
			return cmp.Or(cmp.Compare(min(g.records[a].root, 1), min(g.records[b].root, 1)), cmp.Compare(a, b))
		})
		for _, id := range members[1:] {
			result[id] = members[0]
		}
	}
	return result
}

// linkCopies pairs the given records with their partners and moves the links
// that lose a place to a better pair. It returns how many of the given records
// have a link. With rematch, a record that loses its link goes back to
// workspace matching.
func linkCopies(ctx context.Context, tx pgx.Tx, ids []int64, times []time.Time, rematch bool) (int, error) {
	graph, err := loadCopyGraph(ctx, tx, ids, times)
	if err != nil {
		return 0, fmt.Errorf("find records of the same observation: %w", err)
	}
	roots := make(map[int64]int64)
	if len(graph.edges) == 0 {
		for id, record := range graph.records {
			roots[id] = record.root
		}
	} else {
		roots = graph.roots(graph.pairs(nil))
		if err := graph.moveLinks(ctx, tx, roots, rematch); err != nil {
			return 0, fmt.Errorf("link records of the same observation: %w", err)
		}
	}
	linked := 0
	for _, id := range ids {
		if roots[id] != 0 {
			linked++
		}
	}
	return linked, nil
}

const insertCopyLinksSQL = `
	INSERT INTO detection_links (detection_id, observed_at, primary_id, primary_observed_at, reason, distance_m)
	SELECT d.id, d.observed_at, p.id, p.observed_at, 'same_observation', ST_Distance(d.geom::geography, p.geom::geography)
	FROM unnest($1::bigint[], $2::timestamptz[], $3::bigint[], $4::timestamptz[]) AS r (id, at, primary_id, primary_at)
	CROSS JOIN LATERAL (SELECT * FROM detections WHERE (id, observed_at) = (r.id, r.at) LIMIT 1) d
	CROSS JOIN LATERAL (SELECT * FROM detections WHERE (id, observed_at) = (r.primary_id, r.primary_at) LIMIT 1) p`

func (g copyGraph) insertLinks(ctx context.Context, tx pgx.Tx, roots map[int64]int64) error {
	var ids, primaries []int64
	var times, primaryTimes []time.Time
	for id, root := range roots {
		ids, times = append(ids, id), append(times, g.records[id].observedAt)
		primaries, primaryTimes = append(primaries, root), append(primaryTimes, g.records[root].observedAt)
	}
	if len(ids) == 0 {
		return nil
	}
	tag, err := tx.Exec(ctx, insertCopyLinksSQL, ids, times, primaries, primaryTimes)
	if err == nil && tag.RowsAffected() != int64(len(ids)) {
		err = fmt.Errorf("stored %d of %d links", tag.RowsAffected(), len(ids))
	}
	return err
}

func (g copyGraph) moveLinks(ctx context.Context, tx pgx.Tx, roots map[int64]int64, rematch bool) error {
	// A Fire Map receipt follows the record that it names.
	type publicKey struct {
		sourceKey string
		at        int64
	}
	named := make(map[publicKey]int64)
	for id, record := range g.records {
		if record.source != fireMapSource {
			named[publicKey{record.sourceKey, record.observedAt.UnixMicro()}] = id
		}
	}
	for id, record := range g.records {
		if record.source != fireMapSource {
			continue
		}
		root, ok := named[publicKey{record.sourceKey, record.observedAt.UnixMicro()}]
		if !ok {
			root = record.root
		}
		if roots[root] != 0 {
			root = roots[root]
		}
		roots[id] = root
	}
	var removed []int64
	var removedTimes []time.Time
	var freedRuns []int64
	added := make(map[int64]int64)
	for id, record := range g.records {
		root := roots[id]
		if root == record.root {
			continue
		}
		if record.root != 0 {
			removed, removedTimes = append(removed, id), append(removedTimes, record.observedAt)
			if root == 0 && record.runID != nil {
				freedRuns = append(freedRuns, *record.runID)
			}
		}
		if root != 0 {
			added[id] = root
		}
	}
	if len(removed) > 0 {
		_, err := tx.Exec(ctx, `
			DELETE FROM detection_links l USING unnest($1::bigint[], $2::timestamptz[]) AS r (id, at)
			WHERE (l.detection_id, l.observed_at) = (r.id, r.at)`, removed, removedTimes)
		if err != nil {
			return err
		}
	}
	if err := g.insertLinks(ctx, tx, added); err != nil {
		return err
	}
	if rematch && len(freedRuns) > 0 {
		// This record had no match of its own while it had a link.
		_, err := tx.Exec(ctx, `
			INSERT INTO detection_match_runs (ingest_run_id) SELECT DISTINCT unnest($1::bigint[])
			ON CONFLICT DO NOTHING`, freedRuns)
		return err
	}
	return nil
}
