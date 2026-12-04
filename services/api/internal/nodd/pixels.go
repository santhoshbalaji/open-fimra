package nodd

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/batchatco/go-native-netcdf/netcdf"
	"github.com/batchatco/go-native-netcdf/netcdf/api"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/firms"
)

type bounds = firms.Bounds

func contains(box bounds, lon, lat float64) bool {
	return lon >= box.West && lon <= box.East && lat >= box.South && lat <= box.North
}

func intersects(a, b bounds) bool {
	return a.West <= b.East && a.East >= b.West && a.South <= b.North && a.North >= b.South
}

var polygonWKT = regexp.MustCompile(`(?i)^POLYGON\s*\(\s*\(([0-9 .,eE+\-]+)\)\s*\)$`)

func footprint(attrs api.AttributeMap) (*bounds, string) {
	value, _ := attrs.Get("geospatial_bounds")
	wkt, _ := value.(string)
	match := polygonWKT.FindStringSubmatch(strings.TrimSpace(wkt))
	if match == nil {
		return nil, ""
	}
	box := bounds{West: 180, South: 90, East: -180, North: -90}
	vertices := strings.Split(match[1], ",")
	if len(vertices) < 4 {
		return nil, ""
	}
	var first, last [2]float64
	for i, vertex := range vertices {
		xy := strings.Fields(vertex)
		if len(xy) != 2 {
			return nil, ""
		}
		lon, xerr := strconv.ParseFloat(xy[0], 64)
		lat, yerr := strconv.ParseFloat(xy[1], 64)
		if xerr != nil || yerr != nil || math.Abs(lon) > 180 || math.Abs(lat) > 90 {
			return nil, ""
		}
		last = [2]float64{lon, lat}
		if i == 0 {
			first = last
		}
		box.West, box.East = min(box.West, lon), max(box.East, lon)
		box.South, box.North = min(box.South, lat), max(box.North, lat)
	}
	// The coordinates are rounded and the edges are sampled. For polar or
	// dateline-crossing swaths, fall back to the actual fire points.
	if box.East-box.West >= 180 || box.North > 65 || box.South < -65 {
		return nil, ""
	}
	if first != last {
		vertices = append(vertices, vertices[0])
	}
	const padding = 0.25
	return &bounds{West: box.West - padding, East: box.East + padding, South: box.South - padding, North: box.North + padding},
		"POLYGON((" + strings.Join(vertices, ",") + "))"
}

type decoded struct {
	box    *bounds
	wkt    string
	pixels []firms.Observation
	// A swath outside the current areas may need decoding if the areas change.
	pixelsRead bool
}

func readPixels(file api.ReadSeekerCloser, g granule, sat Satellite, boxes []bounds) (data decoded, err error) {
	// Isolate any parser panic to the bad granule.
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("NetCDF parser: %v", p)
		}
	}()
	group, err := netcdf.New(file)
	if err != nil {
		return decoded{}, err
	}
	defer group.Close()
	data.box, data.wkt = footprint(group.Attributes())
	if !data.covers(boxes) {
		return data, nil
	}
	data.pixelsRead = true
	lat, err := group.GetVarGetter("FP_Latitude")
	if err != nil {
		return decoded{}, err
	}
	dims := lat.Dimensions()
	if len(dims) != 1 || dims[0] != "nfire" || lat.Len() < 0 || lat.Len() > 20_000 {
		return decoded{}, fmt.Errorf("invalid fire pixel dimension: %v, %d pixels", dims, lat.Len())
	}
	count := int(lat.Len())
	if count == 0 {
		return data, nil
	}
	netCDFID, _ := group.Attributes().Get("id")
	id, _ := netCDFID.(string)
	columns := make(map[string][]string)
	for _, name := range group.ListVariables() {
		if !strings.HasPrefix(name, "FP_") {
			continue
		}
		v, err := group.GetVarGetter(name)
		if err != nil {
			return decoded{}, err
		}
		dims := v.Dimensions()
		if len(dims) != 1 || dims[0] != "nfire" || v.Len() != int64(count) {
			return decoded{}, fmt.Errorf("unexpected dimensions for %s", name)
		}
		keepFill := name == "FP_Confidence" || name == "FP_FireMask" || name == "FP_PixelArea"
		column, err := pixelColumn(v, keepFill)
		if err != nil {
			return decoded{}, fmt.Errorf("read %s: %w", name, err)
		}
		columns[name] = column
	}
	for _, name := range []string{"FP_Latitude", "FP_Longitude", "FP_Line", "FP_Sample"} {
		if columns[name] == nil {
			return decoded{}, fmt.Errorf("missing %s", name)
		}
	}
	for i := range count {
		raw := make(map[string]string, len(columns)+8)
		for name, column := range columns {
			raw[name] = column[i]
		}
		lat, lon := nativeNumber(raw["FP_Latitude"]), nativeNumber(raw["FP_Longitude"])
		line, lerr := strconv.Atoi(raw["FP_Line"])
		sample, serr := strconv.Atoi(raw["FP_Sample"])
		if lat == nil || lon == nil || math.Abs(*lat) > 90 || math.Abs(*lon) > 180 ||
			lerr != nil || serr != nil || line < 0 || sample < 0 {
			return decoded{}, fmt.Errorf("invalid location or index for fire pixel %d", i)
		}
		raw["granule_id"], raw["netcdf_id"], raw["pixel_index"] = g.ID, id, strconv.Itoa(i)
		raw["object_key"], raw["object_etag"] = g.Key, g.ETag
		raw["granule_start"], raw["granule_end"] = g.Start.Format(timestamp), g.End.Format(timestamp)
		raw["object_last_modified"] = g.Modified.Format(timestamp)
		pixel := firms.Observation{
			NativeID:              fmt.Sprintf("%s:%d:%d", g.ID, line, sample),
			NativeIDHasObservedAt: true,
			Latitude:              *lat, Longitude: *lon, ObservedAt: g.Start,
			Satellite: strings.ToUpper(sat.Code), Instrument: "VIIRS",
			FRP: nativeNumber(raw["FP_FireRadiativePower"]), Brightness: nativeNumber(raw["FP_BT4um"]),
			Confidence: fireConfidence(raw["FP_FireMask"]), Raw: raw,
		}
		switch raw["FP_Day"] {
		case "1":
			pixel.DayNight = "D"
		case "0":
			pixel.DayNight = "N"
		}
		pixel.ScanMetres, pixel.TrackMetres = footprintMetres(sample)
		data.pixels = append(data.pixels, pixel)
	}
	return data, nil
}

// The VIIRS fire-mask class supplies the confidence even if the native
// percentage is populated. Keep that percentage as source evidence only.
func fireConfidence(mask string) string {
	switch mask {
	case "7":
		return "low"
	case "8":
		return "nominal"
	case "9":
		return "high"
	default:
		return ""
	}
}

// Project the VIIRS I-band footprint onto a spherical Earth at the centre
// of the sample. See the connector README and migration 00044.
func footprintMetres(sample int) (scan, track *float64) {
	const (
		samples         = 6400
		threeSampleZone = 1184 // aggregated columns per half-swath
		twoSampleZone   = 736
		twoSampleLimit  = threeSampleZone + twoSampleZone
		nativeSamples   = 3*threeSampleZone + 2*twoSampleZone + 1280
		pitch           = (56.28 * math.Pi / 180) / nativeSamples
		earthRadius     = 6378137.0
		height          = 825200.0
		nadirTrack      = 360.0
	)
	if sample < 0 || sample >= samples {
		return nil, nil
	}
	fromNadir := 3199.5 - float64(min(sample, samples-1-sample))
	nativeOffset := 3*min(fromNadir, threeSampleZone) +
		2*min(max(fromNadir-threeSampleZone, 0), twoSampleZone) +
		max(fromNadir-twoSampleLimit, 0)
	aggregation := 1.0
	switch {
	case fromNadir < threeSampleZone:
		aggregation = 3
	case fromNadir < twoSampleLimit:
		aggregation = 2
	}
	sin, cos := math.Sincos(nativeOffset * pitch)
	orbitRadius := earthRadius + height
	ratio := earthRadius / orbitRadius
	root := math.Sqrt(ratio*ratio - sin*sin)
	scanMetres := earthRadius * (cos/root - 1) * pitch * aggregation
	trackMetres := orbitRadius * (cos - root) * (nadirTrack / height)
	return &scanMetres, &trackMetres
}

const timestamp = "2006-01-02T15:04:05.999999999Z07:00"

func (d decoded) covers(boxes []bounds) bool {
	for _, box := range boxes {
		if d.box == nil || intersects(*d.box, box) {
			return true
		}
	}
	return false
}

func nativeNumber(s string) *float64 {
	f, err := strconv.ParseFloat(s, 32)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return &f
}

// Only the sparse record uses these three numeric types in the operational
// files. The native QA and FRP area fields retain their numeric fills in raw.
func pixelColumn(v api.VarGetter, keepFill bool) ([]string, error) {
	value, err := v.Values()
	if err != nil {
		return nil, err
	}
	fill, _ := v.Attributes().Get("_FillValue")
	out := make([]string, int(v.Len()))
	switch values := value.(type) {
	case []int16:
		for i, n := range values {
			if keepFill || any(n) != fill {
				out[i] = strconv.FormatInt(int64(n), 10)
			}
		}
	case []int32:
		for i, n := range values {
			if keepFill || any(n) != fill {
				out[i] = strconv.FormatInt(int64(n), 10)
			}
		}
	case []float32:
		for i, n := range values {
			if (keepFill || any(n) != fill) && !math.IsNaN(float64(n)) && !math.IsInf(float64(n), 0) {
				out[i] = strconv.FormatFloat(float64(n), 'g', -1, 32)
			}
		}
	default:
		return nil, fmt.Errorf("unexpected pixel array %T", value)
	}
	return out, nil
}
