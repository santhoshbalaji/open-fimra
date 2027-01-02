package main

import (
	"context"
	"encoding/csv"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// Units from a list. A department types, pastes or uploads its units: name,
// level, parent and the districts each covers. No map file is needed. A map
// can be added later for any level; units whose code or name it matches keep
// their people, cases and reports.

var unitColumns = []string{"Name", "Level", "Parent", "Districts", "Code"}

const maxUnitRows = 500

type unitRow struct {
	Name      string `json:"name"`
	Level     string `json:"level"`
	Parent    string `json:"parent"`
	Districts string `json:"districts"`
	Code      string `json:"code"`
}

type checkedUnit struct {
	Row      int      `json:"row"`
	Name     string   `json:"name"`
	Level    string   `json:"level"`
	Parent   string   `json:"parent"`
	Problems []string `json:"problems"`

	depth     int16
	code      string
	path      string
	parent    string
	districts []string
}

type listedUnit struct {
	ID        string   `json:"id"`
	Depth     int16    `json:"depth"`
	Code      string   `json:"code"`
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	Parent    string   `json:"parentPath"`
	Districts []string `json:"districts"`
	People    int      `json:"people"`
	OpenCases int      `json:"openCases"`
	Mapped    bool     `json:"mapped"`
}

type unitTree struct {
	setup     setupContext
	finished  bool
	levels    []setupLevel
	units     []listedUnit
	districts map[string]string // folded name → code
	names     []string
	stateName string
}

func (a api) unitsError(w http.ResponseWriter, err error) {
	a.writeProblem(w, err, "Unit not found.", "Could not handle the units")
}

const unitListSQL = `
SELECT u.id::text, u.depth, u.code, u.name, u.path::text,
       CASE WHEN u.depth > 0 THEN subpath(u.path, 0, nlevel(u.path) - 1)::text ELSE '' END,
       COALESCE((SELECT array_agg(d.name ORDER BY d.name) FROM unit_districts x
                 JOIN workspace_districts d ON (d.workspace_id, d.code) = (x.workspace_id, x.district_code)
                 WHERE x.hierarchy_id = u.hierarchy_id AND x.unit_path = u.path), '{}'),
       (SELECT count(DISTINCT user_id)::int FROM role_assignments r WHERE r.hierarchy_id = u.hierarchy_id AND r.unit_path = u.path),
       (SELECT count(*)::int FROM alerts a JOIN workflow_instances i ON i.alert_id = a.id
        JOIN workflow_steps s ON (s.template_id, s.slug) = (i.template_id, i.current_step)
        WHERE a.hierarchy_id = u.hierarchy_id AND a.unit_path <@ u.path AND NOT s.terminal),
       u.geom IS NOT NULL
FROM units u WHERE u.hierarchy_id = $1 AND u.valid_to IS NULL ORDER BY u.path LIMIT 5000`

func (a api) loadUnitTree(ctx context.Context, db pgxQuerier, s setupContext) (unitTree, error) {
	t := unitTree{setup: s, districts: map[string]string{}}
	err := db.QueryRow(ctx, `SELECT s.finished_at IS NOT NULL, COALESCE(root.name, w.name)
		FROM workspace_setup s JOIN workspaces w ON w.id = s.workspace_id
		LEFT JOIN units root ON root.hierarchy_id = s.hierarchy_id AND root.depth = 0 AND root.valid_to IS NULL
		WHERE s.workspace_id = $1`, s.workspaceID).Scan(&t.finished, &t.stateName)
	if err != nil {
		return t, err
	}
	rows, err := db.Query(ctx, `SELECT depth, slug, labels, 0::bigint, optional FROM hierarchy_levels
		WHERE hierarchy_id = $1 ORDER BY depth`, s.hierarchyID)
	if err != nil {
		return t, err
	}
	if t.levels, err = pgx.CollectRows(rows, pgx.RowToStructByPos[setupLevel]); err != nil {
		return t, err
	}
	rows, err = db.Query(ctx, unitListSQL, s.hierarchyID)
	if err != nil {
		return t, err
	}
	if t.units, err = pgx.CollectRows(rows, pgx.RowToStructByPos[listedUnit]); err != nil {
		return t, err
	}
	rows, err = db.Query(ctx, `SELECT code, name FROM workspace_districts WHERE workspace_id = $1 ORDER BY name`, s.workspaceID)
	if err != nil {
		return t, err
	}
	var code, name string
	_, err = pgx.ForEachRow(rows, []any{&code, &name}, func() error {
		t.districts[fold(name)] = code
		t.names = append(t.names, name)
		return nil
	})
	return t, err
}

type pgxQuerier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

func fold(value string) string {
	return strings.ToLower(strings.Join(strings.Fields(value), " "))
}

func (t unitTree) levelName(depth int16) string {
	if int(depth) < len(t.levels) {
		return t.levels[depth].Labels["en"]
	}
	return ""
}

func (t unitTree) json() map[string]any {
	names := t.names
	if names == nil {
		names = []string{}
	}
	units := t.units
	if units == nil {
		units = []listedUnit{}
	}
	return map[string]any{"state": t.stateName, "levels": t.levels, "units": units, "districts": names,
		"presets": hierarchyPresets, "maxRows": maxUnitRows}
}

// unitLabel turns a code or a name into one part of a unit's path: lowercase
// letters, digits and underscores, as the map import does.
func unitLabel(code string) string {
	var b strings.Builder
	gap := false
	for _, r := range strings.ToLower(code) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' {
			if gap && b.Len() > 0 {
				b.WriteByte('_')
			}
			b.WriteRune(r)
			gap = false
		} else {
			gap = true
		}
	}
	label := b.String()
	if len(label) > 60 {
		label = strings.TrimRight(label[:60], "_")
	}
	return label
}

var districtSplit = regexp.MustCompile(`[;,\n]+`)

// checkUnits finds each row's level, parent and districts, and gives its
// problems in plain words. Rows can name parents from the same sheet.
func (t unitTree) checkUnits(rows []unitRow) []checkedUnit {
	checked := make([]checkedUnit, len(rows))
	byDepth := make([]int, len(rows))
	for i, row := range rows {
		c := &checked[i]
		*c = checkedUnit{Row: i + 1, Name: strings.Join(strings.Fields(row.Name), " "), Level: strings.TrimSpace(row.Level),
			Parent: strings.TrimSpace(row.Parent), Problems: []string{}, depth: -1}
		if !plainText(c.Name, 120) {
			c.Problems = append(c.Problems, "Write the unit's name, up to 120 letters.")
		}
		for _, level := range t.levels {
			match := strings.EqualFold(c.Level, level.Slug)
			for _, label := range level.Labels {
				match = match || fold(label) == fold(c.Level)
			}
			if match {
				c.depth = level.Depth
			}
		}
		switch {
		case c.depth == 0:
			c.Problems = append(c.Problems, "The state is already there. Choose a level below it.")
		case c.depth < 0:
			var names []string
			for _, level := range t.levels[1:] {
				names = append(names, level.Labels["en"])
			}
			c.Problems = append(c.Problems, "Choose the level: "+strings.Join(names, ", ")+".")
		}
		for _, name := range districtSplit.Split(row.Districts, -1) {
			if name = strings.TrimSpace(name); name == "" {
				continue
			}
			code, ok := t.districts[fold(name)]
			switch {
			case len(t.districts) == 0:
				c.Problems = append(c.Problems, "The district list is not loaded yet, so leave Districts empty for now.")
			case !ok:
				c.Problems = append(c.Problems, name+" is not a district of "+t.stateName+". Check the spelling.")
			case !slices.Contains(c.districts, code):
				c.districts = append(c.districts, code)
			}
		}
		c.code = strings.TrimSpace(row.Code)
		if c.code != "" && (!plainText(c.code, 40) || unitLabel(c.code) == "") {
			c.Problems = append(c.Problems, "Use letters and numbers in the code, or leave it empty.")
		}
		byDepth[i] = i
	}
	slices.SortStableFunc(byDepth, func(x, y int) int { return int(checked[x].depth) - int(checked[y].depth) })

	// Parents come from the units already there or from rows higher up the
	// hierarchy in the same sheet.
	type known struct {
		depth      int16
		name, code string
		path       string
	}
	var all []known
	taken := map[string]bool{}
	for _, u := range t.units {
		all = append(all, known{u.Depth, u.Name, u.Code, u.Path})
		taken[u.Path] = true
	}
	for _, i := range byDepth {
		c := &checked[i]
		if c.depth <= 0 || len(c.Problems) > 0 {
			continue
		}
		var parents []known
		for _, k := range all {
			if t.parentAllowed(c.depth, k.depth) && (c.Parent == "" && k.depth == 0 ||
				c.Parent != "" && (fold(k.name) == fold(c.Parent) || strings.EqualFold(k.code, c.Parent))) {
				parents = append(parents, k)
			}
		}
		switch {
		case len(parents) == 0 && c.Parent == "":
			c.Problems = append(c.Problems, "Write the unit above it in Parent.")
		case len(parents) == 0:
			c.Problems = append(c.Problems, "No unit called "+c.Parent+" can be above a "+t.levelName(c.depth)+". Check the name and level.")
		case len(parents) > 1:
			c.Problems = append(c.Problems, "More than one unit is called "+c.Parent+". Write its code instead.")
		}
		if len(c.Problems) > 0 {
			continue
		}
		c.parent = parents[0].path
		if c.Parent == "" {
			c.Parent = t.stateName
		}
		for _, k := range all {
			if fold(k.name) == fold(c.Name) && len(k.path) > len(c.parent) && strings.HasPrefix(k.path, c.parent+".") &&
				!strings.Contains(k.path[len(c.parent)+1:], ".") {
				c.Problems = append(c.Problems, "There is already a unit called "+c.Name+" under "+c.Parent+".")
			}
		}
		label := unitLabel(c.code)
		if c.code == "" {
			// A name in another script gets a code from its level.
			base := unitLabel(c.Name)
			if base == "" {
				base = unitLabel(t.levels[c.depth].Slug)
			}
			label = base
			for n := 2; taken[c.parent+"."+label]; n++ {
				label = base + "_" + strconv.Itoa(n)
			}
			c.code = label
		} else if taken[c.parent+"."+label] {
			c.Problems = append(c.Problems, "Another unit under "+c.Parent+" has the code "+c.code+".")
		}
		if len(c.Problems) > 0 {
			continue
		}
		c.path = c.parent + "." + label
		taken[c.path] = true
		all = append(all, known{c.depth, c.Name, c.code, c.path})
	}
	for i := range checked {
		if checked[i].Level == "" && checked[i].depth > 0 {
			checked[i].Level = t.levelName(checked[i].depth)
		}
	}
	return checked
}

// parentAllowed matches hierarchy_parent_allowed: every level between them is optional.
func (t unitTree) parentAllowed(child, parent int16) bool {
	if parent >= child {
		return false
	}
	for _, level := range t.levels {
		if level.Depth > parent && level.Depth < child && !level.Optional {
			return false
		}
	}
	return true
}

func (a api) unitsAdminTree(w http.ResponseWriter, r *http.Request) (unitTree, bool) {
	s, ok := a.setupAdmin(w, r)
	if !ok {
		return unitTree{}, false
	}
	var t unitTree
	err := pgx.BeginFunc(r.Context(), a.reader, func(tx pgx.Tx) error {
		var err error
		t, err = a.loadUnitTree(r.Context(), tx, s)
		return err
	})
	if err != nil {
		a.unitsError(w, err)
		return t, false
	}
	return t, true
}

func (a api) listUnits(w http.ResponseWriter, r *http.Request) {
	t, ok := a.unitsAdminTree(w, r)
	if ok {
		writeJSON(w, http.StatusOK, t.json())
	}
}

func readUnitRows(w http.ResponseWriter, r *http.Request) ([]unitRow, error) {
	var rows []unitRow
	table, err := readUpload(w, r, &rows, "Send a file, pasted rows or a list of units.")
	if err != nil {
		return nil, err
	}
	if table != nil {
		index, body := sheetColumns(table, unitColumns)
		rows = []unitRow{}
		for _, line := range body {
			cell := func(column string) string { return sheetCell(index, line, column) }
			row := unitRow{Name: cell("Name"), Level: cell("Level"), Parent: cell("Parent"), Districts: cell("Districts"), Code: cell("Code")}
			if row != (unitRow{}) {
				rows = append(rows, row)
			}
		}
	}
	switch {
	case len(rows) == 0:
		return nil, problem(http.StatusUnprocessableEntity, "The sheet has no units in it. Write one unit on each row under the headers.")
	case len(rows) > maxUnitRows:
		return nil, problem(http.StatusUnprocessableEntity, fmt.Sprintf("Add at most %d units at once. Split the sheet.", maxUnitRows))
	}
	return rows, nil
}

// checkUnitRows answers each row with its problems. Nothing is saved.
func (a api) checkUnitRows(w http.ResponseWriter, r *http.Request) {
	t, ok := a.unitsAdminTree(w, r)
	if !ok {
		return
	}
	rows, err := readUnitRows(w, r)
	if err != nil {
		a.unitsError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rows": t.checkUnits(rows)})
}

// addUnits adds the rows without problems, in the order of the levels, and
// answers which rows were skipped.
func (a api) addUnits(w http.ResponseWriter, r *http.Request) {
	s, ok := a.setupAdmin(w, r)
	if !ok {
		return
	}
	single := !strings.HasSuffix(r.URL.Path, "/batch")
	var rows []unitRow
	var err error
	if single {
		var row unitRow
		if !decodeJSON(w, r, 8<<10, &row) {
			return
		}
		rows = []unitRow{row}
	} else if rows, err = readUnitRows(w, r); err != nil {
		a.unitsError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	caller := ctx.Value(identityKey{}).(identity)
	var checked []checkedUnit
	var tree unitTree
	err = pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT 1 FROM workspace_setup WHERE workspace_id = $1 FOR UPDATE", s.workspaceID); err != nil {
			return err
		}
		t, err := a.loadUnitTree(ctx, tx, s)
		if err != nil {
			return err
		}
		checked = t.checkUnits(rows)
		if single && len(checked[0].Problems) > 0 {
			return problem(http.StatusUnprocessableEntity, checked[0].Problems[0])
		}
		slices.SortStableFunc(checked, func(x, y checkedUnit) int { return int(x.depth) - int(y.depth) })
		added := 0
		for _, c := range checked {
			if len(c.Problems) > 0 {
				continue
			}
			// Units made during setup count from the start, like the first
			// map files, so the last day's hotspots find them.
			if _, err := tx.Exec(ctx, `
				WITH unit AS (
					INSERT INTO units (hierarchy_id, depth, code, name, path, valid_from)
					VALUES ($1, $2, $3, $4, $5::ltree, CASE WHEN $7 THEN now() ELSE '-infinity' END)
				)
				INSERT INTO unit_districts (workspace_id, hierarchy_id, unit_path, district_code)
				SELECT $6, $1, $5::ltree, code FROM unnest($8::text[]) code`,
				s.hierarchyID, c.depth, c.code, c.Name, c.path, s.workspaceID, t.finished, c.districts); err != nil {
				return fmt.Errorf("add unit %s: %w", c.path, err)
			}
			added++
		}
		if _, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
			VALUES ($1, 'user', $2, 'unit.add', 'hierarchy', $3::text, jsonb_build_object('units', $4::int, 'skipped', $5::int))`,
			s.workspaceID, caller.Subject, s.hierarchyID, added, len(checked)-added); err != nil {
			return err
		}
		tree, err = a.loadUnitTree(ctx, tx, s)
		return err
	})
	if err != nil {
		a.unitsError(w, err)
		return
	}
	body := tree.json()
	skipped := []checkedUnit{}
	for _, c := range checked {
		if len(c.Problems) > 0 {
			skipped = append(skipped, c)
		}
	}
	body["skipped"] = skipped
	status := http.StatusOK
	if single {
		status = http.StatusCreated
	}
	writeJSON(w, status, body)
}

type unitChange struct {
	Name      *string   `json:"name"`
	Parent    *string   `json:"parentPath"`
	Districts *[]string `json:"districts"`
}

// Tables that keep a unit's path in a case, report or setting. A unit named
// in any of them keeps its place in the hierarchy.
const unitInUseSQL = `
SELECT EXISTS (SELECT FROM alerts WHERE hierarchy_id = $1 AND (unit_path <@ $2 OR unit_paths && ARRAY(
           SELECT path FROM units WHERE hierarchy_id = $1 AND path <@ $2)))
    OR EXISTS (SELECT FROM detection_matches m WHERE m.hierarchy_unit_paths ? $1::text AND EXISTS (
           SELECT FROM jsonb_array_elements_text(m.hierarchy_unit_paths -> $1::text) p WHERE p::ltree <@ $2))
    OR EXISTS (SELECT FROM daily_return_notices WHERE unit_path <@ $2)
    OR EXISTS (SELECT FROM dispatch_rules WHERE lead_hierarchy_id = $1 AND lead_path <@ $2)
    OR EXISTS (SELECT FROM dispatch_rule_support WHERE hierarchy_id = $1 AND unit_path <@ $2)
    OR EXISTS (SELECT FROM duty_service_units WHERE hierarchy_id = $1 AND unit_path <@ $2)
    OR EXISTS (SELECT FROM forms WHERE owner_hierarchy_id = $1 AND owner_unit_path <@ $2)
    OR EXISTS (SELECT FROM operations_records WHERE hierarchy_id = $1 AND unit_path <@ $2)
    OR EXISTS (SELECT FROM referral_grants WHERE hierarchy_id = $1 AND unit_path <@ $2)
    OR EXISTS (SELECT FROM situation_reports WHERE hierarchy_id = $1 AND unit_path <@ $2)
    OR EXISTS (SELECT FROM national_states WHERE hierarchy_id = $1 AND unit_path <@ $2)`

func (a api) changeUnit(w http.ResponseWriter, r *http.Request) {
	s, ok := a.setupAdmin(w, r)
	if !ok {
		return
	}
	var in unitChange
	closing := strings.HasSuffix(r.URL.Path, "/close")
	if !closing && !decodeJSON(w, r, 16<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	caller := ctx.Value(identityKey{}).(identity)
	var tree unitTree
	err := pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT 1 FROM workspace_setup WHERE workspace_id = $1 FOR UPDATE", s.workspaceID); err != nil {
			return err
		}
		t, err := a.loadUnitTree(ctx, tx, s)
		if err != nil {
			return err
		}
		i := slices.IndexFunc(t.units, func(u listedUnit) bool { return u.ID == chi.URLParam(r, "id") })
		if i < 0 {
			return pgx.ErrNoRows
		}
		unit := t.units[i]
		switch {
		case unit.Depth == 0 && (closing || in.Parent != nil):
			return problem(http.StatusConflict, "The state cannot be moved or closed.")
		case unit.Mapped && (closing || in.Parent != nil || in.Name != nil):
			return problem(http.StatusConflict, "This unit comes from a map file. Change it with a new map file on the Layers page.")
		}
		var action string
		details := map[string]any{"path": unit.Path}
		switch {
		case closing:
			action = "unit.close"
			if err := closeUnit(ctx, tx, s, t, unit); err != nil {
				return err
			}
		default:
			action = "unit.change"
			if in.Name != nil {
				name := strings.Join(strings.Fields(*in.Name), " ")
				if !plainText(name, 120) {
					return problem(http.StatusUnprocessableEntity, "Write the unit's name, up to 120 letters.")
				}
				for _, other := range t.units {
					if other.ID != unit.ID && other.Parent == unit.Parent && fold(other.Name) == fold(name) {
						return problem(http.StatusConflict, "There is already a unit called "+name+" there.")
					}
				}
				if _, err := tx.Exec(ctx, `UPDATE units SET name = $2 WHERE id = $1`, unit.ID, name); err != nil {
					return err
				}
				details["name"] = name
			}
			if in.Districts != nil {
				var codes []string
				for _, name := range *in.Districts {
					code, ok := t.districts[fold(name)]
					if !ok {
						return problem(http.StatusUnprocessableEntity, name+" is not a district of "+t.stateName+".")
					}
					codes = append(codes, code)
				}
				if _, err := tx.Exec(ctx, `WITH cleared AS (
						DELETE FROM unit_districts WHERE hierarchy_id = $1 AND unit_path = $2::ltree
					)
					INSERT INTO unit_districts (workspace_id, hierarchy_id, unit_path, district_code)
					SELECT DISTINCT $3::uuid, $1, $2::ltree, code FROM unnest($4::text[]) code`,
					s.hierarchyID, unit.Path, s.workspaceID, codes); err != nil {
					return err
				}
				details["districts"] = len(codes)
			}
			if in.Parent != nil && *in.Parent != unit.Parent {
				if err := moveUnit(ctx, tx, s, t, unit, *in.Parent); err != nil {
					return err
				}
				details["parentPath"] = *in.Parent
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
			VALUES ($1, 'user', $2, $3, 'unit', $4, $5)`, s.workspaceID, caller.Subject, action, unit.ID, details); err != nil {
			return err
		}
		tree, err = a.loadUnitTree(ctx, tx, s)
		return err
	})
	if err != nil {
		a.unitsError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tree.json())
}

// closeUnit ends a unit once nothing depends on it any more.
func closeUnit(ctx context.Context, tx pgx.Tx, s setupContext, t unitTree, unit listedUnit) error {
	var below []string
	for _, other := range t.units {
		if other.Parent == unit.Path {
			below = append(below, other.Name)
		}
	}
	switch {
	case len(below) > 0:
		return problem(http.StatusConflict, "Move or close the units under "+unit.Name+" first: "+strings.Join(below, ", ")+".")
	case unit.People == 1:
		return problem(http.StatusConflict, "Move the 1 person in "+unit.Name+" to another unit on the People page first.")
	case unit.People > 1:
		return problem(http.StatusConflict, fmt.Sprintf("Move the %d people in %s to other units on the People page first.", unit.People, unit.Name))
	case unit.OpenCases == 1:
		return problem(http.StatusConflict, "Give its 1 open case to another unit, or finish it, first.")
	case unit.OpenCases > 1:
		return problem(http.StatusConflict, fmt.Sprintf("Give its %d open cases to other units, or finish them, first.", unit.OpenCases))
	}
	_, err := tx.Exec(ctx, `
		WITH invited AS (DELETE FROM invitations WHERE hierarchy_id = $1 AND unit_path = $2::ltree),
		districts AS (DELETE FROM unit_districts WHERE hierarchy_id = $1 AND unit_path = $2::ltree)
		UPDATE units SET valid_to = greatest(clock_timestamp(), valid_from + interval '1 microsecond') WHERE id = $3`,
		s.hierarchyID, unit.Path, unit.ID)
	return err
}

// moveUnit puts a unit and the units under it below another parent. Its
// people and their invitations move with it.
func moveUnit(ctx context.Context, tx pgx.Tx, s setupContext, t unitTree, unit listedUnit, parentPath string) error {
	j := slices.IndexFunc(t.units, func(u listedUnit) bool { return u.Path == parentPath })
	switch {
	case j < 0:
		return problem(http.StatusUnprocessableEntity, "Choose the new unit above it from the list.")
	case !t.parentAllowed(unit.Depth, t.units[j].Depth):
		return problem(http.StatusUnprocessableEntity, "A "+t.levelName(unit.Depth)+" cannot be under a "+t.levelName(t.units[j].Depth)+".")
	case strings.HasPrefix(parentPath+".", unit.Path+"."):
		return problem(http.StatusUnprocessableEntity, "A unit cannot move under itself.")
	}
	label := unit.Path[strings.LastIndex(unit.Path, ".")+1:]
	target := parentPath + "." + label
	for _, other := range t.units {
		if other.Path == target {
			return problem(http.StatusConflict, "Another unit under "+t.units[j].Name+" has the code "+unit.Code+".")
		}
	}
	var used bool
	if err := tx.QueryRow(ctx, unitInUseSQL, s.hierarchyID, unit.Path).Scan(&used); err != nil {
		return err
	}
	if used {
		return problem(http.StatusConflict, unit.Name+" already has cases, reports or settings, so it keeps its place. "+
			"Add a new unit under "+t.units[j].Name+", move the people there, and close this one.")
	}
	if _, err := tx.Exec(ctx, `SET CONSTRAINTS ALL DEFERRED`); err != nil {
		return err
	}
	for _, table := range []string{"units", "role_assignments", "invitations", "unit_districts"} {
		column, current := "unit_path", ""
		if table == "units" {
			column, current = "path", " AND valid_to IS NULL"
		}
		if _, err := tx.Exec(ctx, fmt.Sprintf(`UPDATE %s SET %s = $3::ltree || CASE WHEN nlevel(%[2]s) > nlevel($2::ltree) THEN subpath(%[2]s, nlevel($2::ltree)) ELSE '' END
			WHERE hierarchy_id = $1 AND %[2]s <@ $2::ltree%s`, table, column, current), s.hierarchyID, unit.Path, target); err != nil {
			return fmt.Errorf("move %s: %w", table, err)
		}
	}
	return nil
}

// renameLevels changes the names of levels. Their identifiers stay.
func (a api) renameLevels(w http.ResponseWriter, r *http.Request) {
	s, ok := a.setupAdmin(w, r)
	if !ok {
		return
	}
	var in struct {
		Levels []struct {
			Depth  int16       `json:"depth"`
			Labels levelLabels `json:"labels"`
		} `json:"levels"`
	}
	if !decodeJSON(w, r, 16<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	caller := ctx.Value(identityKey{}).(identity)
	var tree unitTree
	err := pgx.BeginFunc(ctx, a.reader, func(tx pgx.Tx) error {
		for _, level := range in.Levels {
			for language, label := range level.Labels {
				level.Labels[language] = strings.TrimSpace(label)
			}
			if !validLabels(level.Labels) {
				return problem(http.StatusUnprocessableEntity, "Give each level a name of up to 60 letters.")
			}
			tag, err := tx.Exec(ctx, `UPDATE hierarchy_levels SET labels = $3 WHERE hierarchy_id = $1 AND depth = $2`,
				s.hierarchyID, level.Depth, level.Labels)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return problem(http.StatusUnprocessableEntity, "Choose one of the listed levels.")
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
			VALUES ($1, 'user', $2, 'unit.levels', 'hierarchy', $3::text, jsonb_build_object('levels', $4::int))`,
			s.workspaceID, caller.Subject, s.hierarchyID, len(in.Levels)); err != nil {
			return err
		}
		var err error
		tree, err = a.loadUnitTree(ctx, tx, s)
		return err
	})
	if err != nil {
		a.unitsError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tree.json())
}

// unitsTemplate downloads the sheet to fill in, with a second sheet of the
// levels, the units already there and the state's districts.
func (a api) unitsTemplate(w http.ResponseWriter, r *http.Request) {
	t, ok := a.unitsAdminTree(w, r)
	if !ok {
		return
	}
	if chi.URLParam(r, "format") == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="units.csv"`)
		_ = csv.NewWriter(w).WriteAll([][]string{unitColumns})
		return
	}
	choices := [][]string{{"Level", "Unit", "Unit level", "District"}}
	for i := 0; i < max(len(t.levels)-1, len(t.units), len(t.names)); i++ {
		row := []string{"", "", "", ""}
		if i+1 < len(t.levels) {
			row[0] = t.levels[i+1].Labels["en"]
		}
		if i < len(t.units) {
			row[1], row[2] = t.units[i].Name, t.levelName(t.units[i].Depth)
		}
		if i < len(t.names) {
			row[3] = t.names[i]
		}
		choices = append(choices, row)
	}
	data, err := writeXLSX([]xlsxSheet{{"Units", [][]string{unitColumns}}, {"Levels, units and districts", choices}})
	if err != nil {
		a.unitsError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", `attachment; filename="units.xlsx"`)
	_, _ = w.Write(data)
}
