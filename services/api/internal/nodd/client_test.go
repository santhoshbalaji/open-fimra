package nodd

import (
	"bytes"
	"encoding/xml"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

func TestFetchGranules(t *testing.T) {
	const day = "2026/11/27/"
	const fireKey = prefix + day + "EFIRE-VIIRSI_v1r3_n20_s202611270001100_e202611270002350_c202611270038210.nc"
	const emptyKey = prefix + day + "EFIRE-VIIRSI_v1r3_n20_s202611270002350_e202611270004000_c202611270039210.nc"
	files := make(map[string][]byte)
	for key, name := range map[string]string{fireKey: "fires.nc", emptyKey: "empty.nc"} {
		data, err := os.ReadFile("../../../../packages/connectors/noaa-nodd/fixtures/" + name)
		if err != nil {
			t.Fatal(err)
		}
		files[key] = data
	}
	var downloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.URL.Path[1:]
		if key != "" {
			if files[key] == nil || r.Header.Get("Range") == "" || r.Header.Get("Authorization") != "" {
				t.Errorf("unexpected object request %s", r.URL.Path)
				http.NotFound(w, r)
				return
			}
			downloads.Add(1)
			w.Header().Set("ETag", `"123"`)
			http.ServeContent(w, r, key, time.Time{}, bytes.NewReader(files[key]))
			return
		}
		query := r.URL.Query()
		if query.Get("list-type") != "2" {
			t.Error("expected ListObjectsV2")
		}
		type object struct {
			Key, LastModified, ETag string
			Size                    int
		}
		page := struct {
			XMLName               xml.Name `xml:"ListBucketResult"`
			IsTruncated           bool
			NextContinuationToken string
			Contents              []object
		}{}
		if query.Get("prefix") == prefix+day {
			key := fireKey
			if query.Get("continuation-token") == "next+token" {
				key = emptyKey
			} else {
				page.IsTruncated, page.NextContinuationToken = true, "next+token"
			}
			page.Contents = []object{{key, "2026-11-27T00:41:00Z", `"123"`, len(files[key])}}
		}
		if err := xml.NewEncoder(w).Encode(page); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	sat := Satellites[0]
	sat.Endpoint = server.URL
	end := time.Date(2026, 11, 27, 1, 0, 0, 0, time.UTC)
	boxes := []bounds{{West: 86, East: 87, South: 16, North: 17}, {West: 70, East: 71, South: 16, North: 17}}
	client := NewClient(server.Client())
	observationSets, receipts, err := client.Fetch(t.Context(), sat, end.Add(-2*time.Hour), end, boxes)
	if err != nil {
		t.Fatal(err)
	}
	if len(observationSets) != 2 || len(observationSets[0]) != 2 || len(observationSets[1]) != 0 {
		t.Fatalf("got observations %v", observationSets)
	}
	if len(receipts) != 2 || receipts[0].ObjectKey != fireKey || !receipts[0].HasFire ||
		receipts[1].ObjectKey != emptyKey || receipts[1].HasFire || receipts[1].Footprint == "" {
		t.Fatalf("got receipts %+v", receipts)
	}
	pixel, fill := observationSets[0][0], observationSets[0][1]
	if pixel.NativeID != "n20_s202611270001100:5:118" || pixel.Satellite != "N20" ||
		pixel.ObservedAt.Format(time.RFC3339) != "2026-11-27T00:01:10Z" ||
		pixel.DayNight != "D" || pixel.Confidence != "nominal" ||
		pixel.Raw["FP_FireMask"] != "8" || pixel.Raw["FP_Confidence"] != "-99" || pixel.Raw["FP_PixelArea"] != "2.125" ||
		pixel.FRP == nil || *pixel.FRP != 11 ||
		pixel.ScanMetres == nil || math.Round(*pixel.ScanMetres) != 720 ||
		pixel.TrackMetres == nil || math.Round(*pixel.TrackMetres) != 753 ||
		fill.FRP != nil || fill.Confidence != "high" ||
		fill.Raw["FP_Confidence"] != "90" || fill.Raw["FP_PixelArea"] != "-9999" ||
		fill.ScanMetres == nil || fill.TrackMetres == nil ||
		fill.Raw["object_last_modified"] != "2026-11-27T00:41:00Z" {
		t.Fatalf("incorrect pixel metadata: %+v, %+v", pixel, fill)
	}
	before := downloads.Load()
	if _, _, err := client.Fetch(t.Context(), sat, end.Add(-2*time.Hour), end, boxes); err != nil {
		t.Fatal(err)
	}
	if downloads.Load() != before {
		t.Fatal("replay downloaded unchanged granules")
	}
}

func TestFireConfidence(t *testing.T) {
	for mask, want := range map[string]string{"7": "low", "8": "nominal", "9": "high", "6": "", "-99": "", "": ""} {
		if got := fireConfidence(mask); got != want {
			t.Errorf("mask %q: got %q, want %q", mask, got, want)
		}
	}
}

func TestFootprintMetres(t *testing.T) {
	for _, tc := range []struct {
		sample      int
		scan, track float64
	}{
		{0, 823, 790},
		{1279, 322, 546},
		{1280, 644, 545},
		{2015, 386, 434},
		{2016, 578, 434},
		{3199, 386, 360},
	} {
		for _, sample := range []int{tc.sample, 6399 - tc.sample} {
			scan, track := footprintMetres(sample)
			if scan == nil || track == nil || math.Round(*scan) != tc.scan || math.Round(*track) != tc.track {
				t.Errorf("unexpected rounded dimensions for sample %d, want %.0f × %.0f m", sample, tc.scan, tc.track)
			}
		}
	}
	for _, sample := range []int{-1, 6400} {
		if scan, track := footprintMetres(sample); scan != nil || track != nil {
			t.Errorf("unexpected dimensions for invalid sample %d", sample)
		}
	}
}
