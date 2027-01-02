package main

import (
	"bytes"
	"compress/gzip"
	"container/list"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
)

// A department without map files still sees its state: the Fire Map's picture
// tiles of land, lines and tree cover. They hold pixels, never boundary
// shapes. This server reads single tiles from the public PMTiles files, so
// browsers ask only the department's own server.

// landKinds names the files of the public picture map.
var landKinds = []string{"base", "canopy", "places"}

const (
	landIndexFile  = "basemap/india/latest.json"
	landIndexAge   = time.Hour
	landCacheBytes = 48 << 20
	landPartLimit  = 4 << 20
)

type landTiles struct {
	mu      sync.Mutex
	files   map[string]string
	checked time.Time
	heads   map[string]pmtilesHeader
	parts   map[string]*list.Element
	order   list.List
	size    int
}

type landPart struct {
	key  string
	data []byte
}

// part keeps the most recently used directories and tiles in memory.
func (l *landTiles) part(key string, read func() ([]byte, error)) ([]byte, error) {
	l.mu.Lock()
	if found := l.parts[key]; found != nil {
		l.order.MoveToFront(found)
		l.mu.Unlock()
		return found.Value.(landPart).data, nil
	}
	l.mu.Unlock()
	data, err := read()
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.parts == nil {
		l.parts = map[string]*list.Element{}
	}
	if l.parts[key] == nil {
		l.parts[key] = l.order.PushFront(landPart{key, data})
		l.size += len(data)
	}
	for l.size > landCacheBytes {
		last := l.order.Back()
		old := l.order.Remove(last).(landPart)
		delete(l.parts, old.key)
		l.size -= len(old.data)
	}
	return data, nil
}

// landFile gives the address of one picture file. The list is read again each
// hour; while that fails, the last list stays in use.
func (f *publicFeed) landFile(ctx context.Context, kind string) (string, error) {
	l := &f.land
	l.mu.Lock()
	files, fresh := l.files, time.Since(l.checked) < landIndexAge
	l.mu.Unlock()
	if !fresh || files == nil {
		var next map[string]string
		err := f.readJSON(ctx, landIndexFile, &next)
		if err != nil && files == nil {
			return "", err
		}
		l.mu.Lock()
		if err == nil {
			l.files, files = next, next
		}
		l.checked = time.Now()
		l.mu.Unlock()
	}
	if !immutablePublicationPath(files[kind]) {
		return "", errors.New("the picture map's list has no file for " + kind)
	}
	return files[kind], nil
}

func (f *publicFeed) landBytes(ctx context.Context, file string, offset, length uint64) ([]byte, error) {
	if length == 0 || length > landPartLimit {
		return nil, fmt.Errorf("%s: a part of %d bytes is out of range", file, length)
	}
	return f.land.part(fmt.Sprintf("%s@%d+%d", file, offset, length), func() ([]byte, error) {
		req, err := f.request(ctx, file)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
		res, err := f.client.Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusPartialContent {
			return nil, fmt.Errorf("%s returned HTTP %d for a part", file, res.StatusCode)
		}
		data := make([]byte, length)
		_, err = io.ReadFull(res.Body, data)
		return data, err
	})
}

// landTile reads one tile. Nil means the map has nothing there.
func (f *publicFeed) landTile(ctx context.Context, kind string, z uint8, x, y uint32) ([]byte, error) {
	file, err := f.landFile(ctx, kind)
	if err != nil {
		return nil, err
	}
	l := &f.land
	l.mu.Lock()
	head, known := l.heads[file]
	l.mu.Unlock()
	if !known {
		raw, err := f.landBytes(ctx, file, 0, pmtilesHeaderLength)
		if err != nil {
			return nil, err
		}
		if head, err = readPMTilesHeader(raw); err != nil {
			return nil, err
		}
		l.mu.Lock()
		if l.heads == nil || len(l.heads) > 12 {
			l.heads = map[string]pmtilesHeader{}
		}
		l.heads[file] = head
		l.mu.Unlock()
	}
	if z < head.minZoom || z > head.maxZoom {
		return nil, nil
	}
	id := pmtilesID(z, x, y)
	offset, length := head.rootOffset, head.rootLength
	for range 4 {
		packed, err := f.landBytes(ctx, file, offset, length)
		if err != nil {
			return nil, err
		}
		entries, err := readPMTilesDirectory(packed)
		if err != nil {
			return nil, err
		}
		i, exact := slices.BinarySearchFunc(entries, id, func(e pmtilesEntry, id uint64) int {
			switch {
			case e.id < id:
				return -1
			case e.id > id:
				return 1
			}
			return 0
		})
		if !exact {
			i--
		}
		if i < 0 {
			return nil, nil
		}
		entry := entries[i]
		if entry.run > 0 {
			if id >= entry.id+entry.run {
				return nil, nil
			}
			return f.landBytes(ctx, file, head.dataOffset+entry.offset, entry.length)
		}
		offset, length = head.leafOffset+entry.offset, entry.length
	}
	return nil, errors.New("the picture file's directories are too deep")
}

const pmtilesHeaderLength = 127

type pmtilesHeader struct {
	rootOffset, rootLength, leafOffset, dataOffset uint64
	minZoom, maxZoom                               uint8
}

type pmtilesEntry struct{ id, offset, length, run uint64 }

func readPMTilesHeader(b []byte) (pmtilesHeader, error) {
	if len(b) < pmtilesHeaderLength || string(b[:7]) != "PMTiles" || b[7] != 3 || b[97] != 2 || b[98] != 1 {
		return pmtilesHeader{}, errors.New("not a PMTiles 3 file with gzip directories and plain pictures")
	}
	at := func(i int) uint64 { return binary.LittleEndian.Uint64(b[i:]) }
	return pmtilesHeader{rootOffset: at(8), rootLength: at(16), leafOffset: at(40), dataOffset: at(56), minZoom: b[100], maxZoom: b[101]}, nil
}

func readPMTilesDirectory(packed []byte) ([]pmtilesEntry, error) {
	stream, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(io.LimitReader(stream, 16<<20))
	if err != nil {
		return nil, err
	}
	r := bytes.NewReader(raw)
	count, err := binary.ReadUvarint(r)
	if err != nil || count > uint64(len(raw)) {
		return nil, errors.New("unreadable PMTiles directory")
	}
	entries := make([]pmtilesEntry, count)
	last := uint64(0)
	for _, set := range []func(e *pmtilesEntry, v uint64, i int){
		func(e *pmtilesEntry, v uint64, _ int) { last += v; e.id = last },
		func(e *pmtilesEntry, v uint64, _ int) { e.run = v },
		func(e *pmtilesEntry, v uint64, _ int) { e.length = v },
		func(e *pmtilesEntry, v uint64, i int) {
			if v == 0 && i > 0 {
				e.offset = entries[i-1].offset + entries[i-1].length
			} else {
				e.offset = v - 1
			}
		},
	} {
		for i := range entries {
			v, err := binary.ReadUvarint(r)
			if err != nil {
				return nil, errors.New("unreadable PMTiles directory")
			}
			set(&entries[i], v, i)
		}
	}
	return entries, nil
}

// pmtilesID numbers a tile along the Hilbert curve, after all wider zooms.
func pmtilesID(z uint8, x, y uint32) uint64 {
	id := (uint64(1)<<(2*z) - 1) / 3
	for s := uint32(1) << z >> 1; s > 0; s >>= 1 {
		var rx, ry uint32
		if x&s > 0 {
			rx = 1
		}
		if y&s > 0 {
			ry = 1
		}
		id += uint64(s) * uint64(s) * uint64((3*rx)^ry)
		if ry == 0 {
			if rx == 1 {
				x, y = s-1-x&(s-1), s-1-y&(s-1)
			}
			x, y = y, x
		}
	}
	return id
}

// landFeed is the public Fire Map for a member of the workspace, or nil after
// an answer was written. state is the workspace's state.
func (a api) landFeed(w http.ResponseWriter, r *http.Request) (feed *publicFeed, state string) {
	err := a.reader.QueryRow(r.Context(), `SELECT COALESCE(w.settings->>'stateCode', '')`+memberWorkspace,
		r.Context().Value(identityKey{}).(identity).Subject, chi.URLParam(r, "slug")).Scan(&state)
	if err == nil {
		feed, err = a.placesOn(r.Context())
	}
	switch {
	case err != nil:
		a.referenceError(w, err)
	case feed == nil:
		writeError(w, http.StatusNotFound, "Map pictures from fimra.cloud are off.")
	}
	return feed, state
}

func (a api) landError(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() == nil {
		a.logger.Warn("Could not read a map picture from the Fire Map", "error", err)
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeError(w, http.StatusServiceUnavailable, "The map picture could not be read from fimra.cloud.")
}

type districtName struct {
	Name      string  `json:"name"`
	Longitude float64 `json:"longitude"`
	Latitude  float64 `json:"latitude"`
}

// districtNames lists where to write each district's name in one state.
func (f *publicFeed) districtNames(ctx context.Context, state string) ([]districtName, error) {
	file, err := f.landFile(ctx, "labels")
	if err != nil {
		return nil, err
	}
	var labels struct {
		Districts [][]any `json:"districts"`
	}
	if err := f.immutableJSON(ctx, file, &labels); err != nil {
		return nil, err
	}
	names := []districtName{}
	for _, row := range labels.Districts {
		if len(row) < 5 || fmt.Sprint(row[4]) != state {
			continue
		}
		name, _ := row[1].(string)
		lng, okLng := row[2].(float64)
		lat, okLat := row[3].(float64)
		if plainText(name, 120) && okLng && okLat {
			names = append(names, districtName{name, lng, lat})
		}
	}
	return names, nil
}

// landDistricts serves the district names of the workspace's state for the map.
func (a api) landDistricts(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	feed, state := a.landFeed(w, r.WithContext(ctx))
	if feed == nil {
		return
	}
	names, err := feed.districtNames(ctx, state)
	if err != nil {
		a.landError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Add("Vary", "Authorization")
	writeJSON(w, http.StatusOK, names)
}

// landPicture serves one picture tile of the public map to a member.
func (a api) landPicture(w http.ResponseWriter, r *http.Request) {
	z, x, y, ok := tileCoordinates(r, ".webp")
	kind := chi.URLParam(r, "kind")
	if !ok || !slices.Contains(landKinds, kind) {
		writeError(w, http.StatusBadRequest, "Invalid tile coordinates.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	feed, _ := a.landFeed(w, r.WithContext(ctx))
	if feed == nil {
		return
	}
	data, err := feed.landTile(ctx, kind, uint8(z), uint32(x), uint32(y))
	if err != nil {
		a.landError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Add("Vary", "Authorization")
	if data == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "image/webp")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	_, _ = w.Write(data)
}
