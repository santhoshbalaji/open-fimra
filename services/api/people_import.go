package main

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
)

// A sheet of people: one row per person under a header row. The columns are
// found by their headers, in any order. Pasted rows without the header take
// the template's order.
var peopleColumns = []string{"Name", "User ID", "Role", "Unit", "Phone"}

const (
	maxPeopleUpload = 2 << 20
	// An .xlsx file is a zip file. The parts read from it are capped, so a
	// small file that unpacks to something huge is refused.
	maxSheetPart = 8 << 20
)

var errSheet = problem(http.StatusUnprocessableEntity,
	"Could not read this file. Use the template, saved as Excel (.xlsx) or CSV.")

// readPeopleUpload takes a multipart form with one file (.xlsx or .csv), or
// JSON with pasted text or with rows.
func readPeopleUpload(w http.ResponseWriter, r *http.Request) ([]personRequest, error) {
	var rows []personRequest
	table, err := readUpload(w, r, &rows, "Send a file, pasted rows or a list of people.")
	if err != nil {
		return nil, err
	}
	if table != nil {
		rows = peopleFromTable(table)
	}
	return limitRows(rows)
}

// readUpload reads one .xlsx or CSV file, or JSON with pasted text or with
// rows. It returns the table, or nil after decoding the rows into rows.
func readUpload(w http.ResponseWriter, r *http.Request, rows any, refusal string) ([][]string, error) {
	r.Body = http.MaxBytesReader(w, r.Body, maxPeopleUpload+(64<<10))
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media == "multipart/form-data" {
		if err := r.ParseMultipartForm(maxPeopleUpload + (64 << 10)); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				return nil, problem(http.StatusRequestEntityTooLarge, "Upload a file of at most 2 MB.")
			}
			return nil, problem(http.StatusBadRequest, "Send a form with one file.")
		}
		defer r.MultipartForm.RemoveAll()
		file, header, err := r.FormFile("file")
		if err != nil {
			return nil, problem(http.StatusBadRequest, "Send a form with one file.")
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, maxPeopleUpload+1))
		if err != nil || len(data) > maxPeopleUpload {
			return nil, problem(http.StatusRequestEntityTooLarge, "Upload a file of at most 2 MB.")
		}
		if strings.EqualFold(path.Ext(header.Filename), ".xlsx") || bytes.HasPrefix(data, []byte("PK\x03\x04")) {
			return readXLSX(data)
		}
		return readDelimited(string(data))
	}
	var in struct {
		Text string          `json:"text"`
		Rows json.RawMessage `json:"rows"`
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&in) != nil || decoder.Decode(new(any)) != io.EOF || (in.Text == "") == (in.Rows == nil) {
		return nil, problem(http.StatusBadRequest, refusal)
	}
	if in.Rows != nil {
		rowDecoder := json.NewDecoder(bytes.NewReader(in.Rows))
		rowDecoder.DisallowUnknownFields()
		if rowDecoder.Decode(rows) != nil {
			return nil, problem(http.StatusBadRequest, refusal)
		}
		return nil, nil
	}
	table, err := readDelimited(in.Text)
	if table == nil && err == nil {
		table = [][]string{}
	}
	return table, err
}

// sheetColumns finds the columns by the header row. Rows without the header
// take the given order.
func sheetColumns(table [][]string, columns []string) (map[string]int, [][]string) {
	index := map[string]int{}
	if len(table) > 0 {
		for i, cell := range table[0] {
			for _, column := range columns {
				if strings.EqualFold(strings.TrimSpace(cell), column) {
					index[column] = i
				}
			}
		}
	}
	if len(index) > 0 {
		return index, table[1:]
	}
	for i, column := range columns {
		index[column] = i
	}
	return index, table
}

func sheetCell(index map[string]int, row []string, column string) string {
	i, ok := index[column]
	if !ok || i >= len(row) {
		return ""
	}
	return strings.TrimSpace(row[i])
}

func limitRows(rows []personRequest) ([]personRequest, error) {
	if len(rows) == 0 {
		return nil, problem(http.StatusUnprocessableEntity, "The sheet has no people in it. Write one person on each row under the headers.")
	}
	if len(rows) > maxPeopleRows {
		return nil, problem(http.StatusUnprocessableEntity, fmt.Sprintf("Add at most %d people at once. Split the sheet.", maxPeopleRows))
	}
	return rows, nil
}

// readDelimited reads CSV, or tab-separated rows pasted from a spreadsheet.
func readDelimited(text string) ([][]string, error) {
	if !utf8.ValidString(text) {
		return nil, problem(http.StatusUnprocessableEntity, "Save the CSV file as UTF-8 text.")
	}
	text = strings.TrimPrefix(text, "\ufeff")
	reader := csv.NewReader(strings.NewReader(text))
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	if first, _, _ := strings.Cut(text, "\n"); strings.Contains(first, "\t") {
		reader.Comma = '\t'
	} else if strings.Count(first, ";") > strings.Count(first, ",") {
		reader.Comma = ';'
	}
	table, err := reader.ReadAll()
	if err != nil {
		return nil, errSheet
	}
	return table, nil
}

// peopleFromTable reads the people and drops empty rows.
func peopleFromTable(table [][]string) []personRequest {
	index, body := sheetColumns(table, peopleColumns)
	rows := []personRequest{}
	for _, row := range body {
		cell := func(column string) string { return sheetCell(index, row, column) }
		p := personRequest{Name: cell("Name"), UserID: cell("User ID"), Role: cell("Role"),
			UnitPath: cell("Unit"), Phone: cell("Phone")}
		if p != (personRequest{}) {
			rows = append(rows, p)
		}
	}
	return rows
}

func readZipPart(files map[string]*zip.File, name string) ([]byte, error) {
	file := files[name]
	if file == nil {
		return nil, nil
	}
	reader, err := file.Open()
	if err != nil {
		return nil, errSheet
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, maxSheetPart+1))
	if err != nil || len(data) > maxSheetPart {
		return nil, errSheet
	}
	return data, nil
}

// readXLSX reads the first sheet of an Excel workbook as text cells.
func readXLSX(data []byte) ([][]string, error) {
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(archive.File) > 1000 {
		return nil, errSheet
	}
	files := map[string]*zip.File{}
	for _, file := range archive.File {
		files[file.Name] = file
	}
	var workbook struct {
		Sheets []struct {
			ID string `xml:"http://schemas.openxmlformats.org/officeDocument/2006/relationships id,attr"`
		} `xml:"sheets>sheet"`
	}
	var links struct {
		Items []struct {
			ID     string `xml:"Id,attr"`
			Target string `xml:"Target,attr"`
		} `xml:"Relationship"`
	}
	if err := unmarshalPart(files, "xl/workbook.xml", &workbook); err != nil || len(workbook.Sheets) == 0 {
		return nil, errSheet
	}
	if err := unmarshalPart(files, "xl/_rels/workbook.xml.rels", &links); err != nil {
		return nil, err
	}
	sheetPath := ""
	for _, link := range links.Items {
		if link.ID == workbook.Sheets[0].ID {
			sheetPath = path.Join("xl", link.Target)
			if strings.HasPrefix(link.Target, "/") {
				sheetPath = strings.TrimPrefix(link.Target, "/")
			}
		}
	}
	var shared struct {
		Items []sheetText `xml:"si"`
	}
	if err := unmarshalPart(files, "xl/sharedStrings.xml", &shared); err != nil {
		return nil, err
	}
	var sheet struct {
		Rows []struct {
			Cells []struct {
				Ref    string    `xml:"r,attr"`
				Type   string    `xml:"t,attr"`
				Value  string    `xml:"v"`
				Inline sheetText `xml:"is"`
			} `xml:"c"`
		} `xml:"sheetData>row"`
	}
	if err := unmarshalPart(files, sheetPath, &sheet); err != nil || files[sheetPath] == nil {
		return nil, errSheet
	}
	if len(sheet.Rows) > maxPeopleRows+100 {
		return nil, problem(http.StatusUnprocessableEntity, fmt.Sprintf("Add at most %d people at once. Split the sheet.", maxPeopleRows))
	}
	table := make([][]string, 0, len(sheet.Rows))
	for _, row := range sheet.Rows {
		var cells []string
		for i, cell := range row.Cells {
			column := columnIndex(cell.Ref, i)
			if column < 0 || column > 50 {
				continue
			}
			for len(cells) <= column {
				cells = append(cells, "")
			}
			switch cell.Type {
			case "s":
				n, err := strconv.Atoi(cell.Value)
				if err != nil || n < 0 || n >= len(shared.Items) {
					return nil, errSheet
				}
				cells[column] = shared.Items[n].String()
			case "inlineStr":
				cells[column] = cell.Inline.String()
			case "", "n":
				cells[column] = plainNumber(cell.Value)
			default:
				cells[column] = cell.Value
			}
		}
		table = append(table, cells)
	}
	return table, nil
}

func unmarshalPart(files map[string]*zip.File, name string, into any) error {
	data, err := readZipPart(files, name)
	if err != nil || data == nil {
		return err
	}
	if xml.Unmarshal(data, into) != nil {
		return errSheet
	}
	return nil
}

// sheetText is a cell's text: plain, or in runs with different styles.
type sheetText struct {
	Text string   `xml:"t"`
	Runs []string `xml:"r>t"`
}

func (t sheetText) String() string { return t.Text + strings.Join(t.Runs, "") }

// columnIndex reads the column of a cell reference such as "C7". Cells
// without a reference follow each other.
func columnIndex(ref string, position int) int {
	if ref == "" {
		return position
	}
	column := 0
	for _, r := range ref {
		if r < 'A' || r > 'Z' {
			break
		}
		column = column*26 + int(r-'A'+1)
	}
	return column - 1
}

// plainNumber writes a phone number saved as a number without an exponent.
func plainNumber(value string) string {
	if f, err := strconv.ParseFloat(value, 64); err == nil && strings.ContainsAny(value, "eE") && f == float64(int64(f)) {
		return strconv.FormatInt(int64(f), 10)
	}
	return value
}

// writeXLSX makes a workbook of plain text sheets, each with a bold header.
func writeXLSX(sheets []xlsxSheet) ([]byte, error) {
	var out bytes.Buffer
	archive := zip.NewWriter(&out)
	add := func(name, content string) error {
		file, err := archive.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)})
		if err == nil {
			_, err = io.WriteString(file, xml.Header+content)
		}
		return err
	}
	var types, names, links strings.Builder
	for i, sheet := range sheets {
		n := strconv.Itoa(i + 1)
		fmt.Fprintf(&types, `<Override PartName="/xl/worksheets/sheet%s.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`, n)
		fmt.Fprintf(&names, `<sheet name="%s" sheetId="%s" r:id="rId%s"/>`, xmlText(sheet.name), n, n)
		fmt.Fprintf(&links, `<Relationship Id="rId%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%s.xml"/>`, n, n)
	}
	const ns = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"`
	parts := [][2]string{
		{"[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
			`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
			`<Default Extension="xml" ContentType="application/xml"/>` +
			`<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
			`<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
			types.String() + `</Types>`},
		{"_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
			`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`},
		{"xl/workbook.xml", `<workbook ` + ns + ` xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
			names.String() + `</sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` + links.String() +
			fmt.Sprintf(`<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`, len(sheets)+1) +
			`</Relationships>`},
		{"xl/styles.xml", `<styleSheet ` + ns + `><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>` +
			`<font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills>` +
			`<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>` +
			`<cellXfs count="3"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="49" applyNumberFormat="1"/></cellXfs></styleSheet>`},
	}
	for _, part := range parts {
		if err := add(part[0], part[1]); err != nil {
			return nil, err
		}
	}
	for i, sheet := range sheets {
		var body strings.Builder
		body.WriteString(`<worksheet ` + ns + `><cols>`)
		for c := range sheet.rows[0] {
			// Every column holds text, so Excel keeps a phone number as written.
			fmt.Fprintf(&body, `<col min="%d" max="%d" width="24" style="2" customWidth="1"/>`, c+1, c+1)
		}
		body.WriteString(`</cols><sheetData>`)
		for r, row := range sheet.rows {
			fmt.Fprintf(&body, `<row r="%d">`, r+1)
			for c, value := range row {
				style := 2
				if r == 0 {
					style = 1
				}
				fmt.Fprintf(&body, `<c r="%s%d" t="inlineStr" s="%d"><is><t>%s</t></is></c>`, string(rune('A'+c)), r+1, style, xmlText(value))
			}
			body.WriteString(`</row>`)
		}
		body.WriteString(`</sheetData></worksheet>`)
		if err := add(fmt.Sprintf("xl/worksheets/sheet%d.xml", i+1), body.String()); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

type xlsxSheet struct {
	name string
	rows [][]string
}

func xmlText(value string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(value))
	return b.String()
}

// peopleTemplate downloads the sheet to fill in: the people sheet, and a
// second sheet with the roles and the workspace's units to copy from.
func (a api) peopleTemplate(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok {
		return
	}
	if chi.URLParam(r, "format") == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="people.csv"`)
		_ = csv.NewWriter(w).WriteAll([][]string{peopleColumns})
		return
	}
	units, err := a.loadPeopleUnits(r.Context(), p)
	if err != nil {
		a.peopleError(w, err)
		return
	}
	choices := [][]string{{"Role", "Unit code", "Unit name", "Level"}}
	for i := 0; i < max(len(accountRoles), len(units)); i++ {
		row := []string{"", "", "", ""}
		if i < len(accountRoles) {
			row[0] = accountRoles[i].Label
		}
		if i < len(units) {
			row[1], row[2], row[3] = units[i].Code, units[i].Name, units[i].Level
		}
		choices = append(choices, row)
	}
	data, err := writeXLSX([]xlsxSheet{{"People", [][]string{peopleColumns}}, {"Roles and units", choices}})
	if err != nil {
		a.peopleError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", `attachment; filename="people.xlsx"`)
	_, _ = w.Write(data)
}
