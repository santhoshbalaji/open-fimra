package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestPMTilesID(t *testing.T) {
	for _, c := range []struct {
		z    uint8
		x, y uint32
		id   uint64
	}{{0, 0, 0, 0}, {1, 0, 0, 1}, {1, 0, 1, 2}, {1, 1, 1, 3}, {1, 1, 0, 4}, {2, 0, 0, 5}, {12, 3423, 1763, 19078479}} {
		if got := pmtilesID(c.z, c.x, c.y); got != c.id {
			t.Errorf("%d/%d/%d is %d, want %d", c.z, c.x, c.y, got, c.id)
		}
	}
}

// A made-up picture file: tiles 1 and 2 share a picture, and tile 3 sits behind a leaf directory.
func TestLandTile(t *testing.T) {
	pack := func(values ...uint64) []byte {
		var raw []byte
		for _, v := range values {
			raw = binary.AppendUvarint(raw, v)
		}
		var out bytes.Buffer
		w := gzip.NewWriter(&out)
		_, _ = w.Write(raw)
		_ = w.Close()
		return out.Bytes()
	}
	leaf := pack(1, 3, 1, 5, 6)                             // tile 3, one tile, five bytes, at offset 5
	root := pack(2, 1, 2, 2, 0, 5, uint64(len(leaf)), 1, 1) // tiles 1–2 at 0; a leaf from 3 on
	file := make([]byte, pmtilesHeaderLength)
	copy(file, "PMTiles\x03")
	put := func(at, value int) { binary.LittleEndian.PutUint64(file[at:], uint64(value)) }
	put(8, pmtilesHeaderLength)
	put(16, len(root))
	put(40, pmtilesHeaderLength+len(root))
	put(56, pmtilesHeaderLength+len(root)+len(leaf))
	file[97], file[98], file[100], file[101] = 2, 1, 0, 1
	file = append(append(append(file, root...), leaf...), "firstthird"...)

	asked := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/"+landIndexFile {
			_, _ = w.Write([]byte(`{"base":"v/map/base.pmtiles","labels":"v/map/labels.json"}`))
			return
		}
		if r.URL.Path == "/v/map/labels.json" {
			_, _ = w.Write([]byte(`{"districts":[[7,"North Hills",76.5,10.1,32],[8,"Elsewhere",80,20,21]]}`))
			return
		}
		asked++
		http.ServeContent(w, r, "base.pmtiles", time.Time{}, bytes.NewReader(file))
	}))
	defer server.Close()
	base, _ := url.Parse(server.URL)
	feed := &publicFeed{base: base, client: server.Client()}
	for range 2 {
		for _, c := range []struct {
			z    uint8
			x, y uint32
			want string
		}{{1, 0, 0, "first"}, {1, 0, 1, "first"}, {1, 1, 1, "third"}, {1, 1, 0, ""}, {0, 0, 0, ""}, {5, 0, 0, ""}} {
			data, err := feed.landTile(context.Background(), "base", c.z, c.x, c.y)
			if err != nil || string(data) != c.want {
				t.Fatalf("%d/%d/%d: %q, %v, want %q", c.z, c.x, c.y, data, err, c.want)
			}
		}
	}
	if asked != 5 {
		t.Errorf("read %d parts of the file, want the header, two directories and two pictures once each", asked)
	}
	if _, err := feed.landTile(context.Background(), "canopy", 1, 0, 0); err == nil {
		t.Error("a list without the file must fail")
	}
	names, err := feed.districtNames(context.Background(), "32")
	if err != nil || len(names) != 1 || names[0] != (districtName{"North Hills", 76.5, 10.1}) {
		t.Errorf("district names: %v, %v", names, err)
	}
}
