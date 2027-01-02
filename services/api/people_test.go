package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func TestNewPassword(t *testing.T) {
	seen := map[string]bool{}
	shape := regexp.MustCompile(`^[a-km-np-z2-9]{4}-[a-km-np-z2-9]{4}-[a-km-np-z2-9]{4}$`)
	for range 200 {
		password, err := newPassword()
		if err != nil {
			t.Fatal(err)
		}
		if !shape.MatchString(password) || strings.ContainsAny(password, "01ilo") {
			t.Fatalf("password %q is not three groups of letters and digits that cannot be confused", password)
		}
		if seen[password] {
			t.Fatalf("password %q came twice", password)
		}
		seen[password] = true
	}
}

func TestSuggestUserID(t *testing.T) {
	for name, want := range map[string]string{
		"Asha Example":          "asha.example",
		"  Ravi   K. Example ":  "ravi.k.example",
		"Zoë D'Souza-Example":   "zoe.dsouza.example",
		"राम":                   "user",
		"7 Demo":                "user7.demo",
		"Al":                    "al.user",
		strings.Repeat("a", 50): strings.Repeat("a", 36),
	} {
		if got := suggestUserID(name); got != want {
			t.Errorf("suggestUserID(%q) = %q, want %q", name, got, want)
		}
		if got := suggestUserID(name); len(got) < 3 || len(got) > 40 || !userIDPattern.MatchString(got) {
			t.Errorf("suggestUserID(%q) = %q is not a valid user ID", name, got)
		}
	}
}

func TestMatchRole(t *testing.T) {
	for value, want := range map[string]string{
		"Range officer": "range_officer", " range  OFFICER ": "range_officer", "field_staff": "field_staff",
		"State administrator": "state_admin", "national_nodal": "", "Officer": "",
	} {
		if got := matchRole(value); got != want {
			t.Errorf("matchRole(%q) = %q, want %q", value, got, want)
		}
	}
}

func TestPeopleFromPastedRows(t *testing.T) {
	want := []personRequest{{Name: "Asha Example", Role: "Field staff", UnitPath: "B01", Phone: "98765 43210"}}
	for name, text := range map[string]string{
		"comma with header":   "\ufeffName,User ID,Role,Unit,Phone\nAsha Example,,Field staff,B01,98765 43210\n,,,,\n",
		"tab from a sheet":    "Asha Example\t\tField staff\tB01\t98765 43210",
		"semicolon":           "Name;Role;Unit;Phone\nAsha Example;Field staff;B01;98765 43210",
		"headers in any case": "phone,UNIT,role,name\n98765 43210,B01,Field staff,Asha Example",
	} {
		table, err := readDelimited(text)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := peopleFromTable(table); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v", name, got)
		}
	}
	if _, err := readDelimited("Name\n\xff"); err == nil {
		t.Error("text that is not UTF-8 was accepted")
	}
}

func TestPeopleWorkbook(t *testing.T) {
	data, err := writeXLSX([]xlsxSheet{
		{"People", [][]string{peopleColumns, {"Asha Example", "", "Range officer", "R1", "98765 43210"}}},
		{"Roles and units", [][]string{{"Role"}, {"Field staff"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	table, err := readXLSX(data)
	if err != nil {
		t.Fatal(err)
	}
	if got := peopleFromTable(table); !reflect.DeepEqual(got, []personRequest{
		{Name: "Asha Example", Role: "Range officer", UnitPath: "R1", Phone: "98765 43210"}}) {
		t.Fatalf("read back %+v from the first sheet", got)
	}

	// Excel writes shared strings, numbers and cells with gaps.
	sheet := `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
		`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="D1" t="s"><v>1</v></c><c r="E1" t="s"><v>2</v></c></row>` +
		`<row r="2"><c r="A2" t="s"><v>3</v></c><c r="D2"><v>101</v></c><c r="E2"><v>9.87654321E9</v></c></row>` +
		`</sheetData></worksheet>`
	shared := `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Name</t></si><si><t>Unit</t></si>` +
		`<si><t>Phone</t></si><si><r><t>Asha </t></r><r><t>Example</t></r></si></sst>`
	table, err = readXLSX(excelFile(t, sheet, shared))
	if err != nil {
		t.Fatal(err)
	}
	if got := peopleFromTable(table); !reflect.DeepEqual(got, []personRequest{{Name: "Asha Example", UnitPath: "101", Phone: "9876543210"}}) {
		t.Fatalf("read %+v from an Excel sheet", got)
	}
}

func TestPeopleWorkbookLimits(t *testing.T) {
	// A sheet that unpacks to more than the cap is refused while reading.
	huge := `<worksheet><sheetData>` + strings.Repeat(" ", maxSheetPart) + `</sheetData></worksheet>`
	if _, err := readXLSX(excelFile(t, huge, "")); !errors.Is(err, errSheet) {
		t.Errorf("an oversized sheet gave %v", err)
	}
	var rows strings.Builder
	for range maxPeopleRows + 101 {
		rows.WriteString(`<row><c t="inlineStr"><is><t>x</t></is></c></row>`)
	}
	if _, err := readXLSX(excelFile(t, `<worksheet><sheetData>`+rows.String()+`</sheetData></worksheet>`, "")); err == nil ||
		!strings.Contains(err.Error(), "at most 500") {
		t.Errorf("a sheet with too many rows gave %v", err)
	}
	for _, data := range [][]byte{[]byte("not a zip"), excelFile(t, `<worksheet><sheetData><row><c t="s"><v>4</v></c></row></sheetData></worksheet>`, "")} {
		if _, err := readXLSX(data); !errors.Is(err, errSheet) {
			t.Errorf("a broken file gave %v", err)
		}
	}
}

// excelFile makes a workbook as Excel lays it out, with one sheet.
func excelFile(t *testing.T, sheet, shared string) []byte {
	t.Helper()
	var out bytes.Buffer
	archive := zip.NewWriter(&out)
	parts := map[string]string{
		"xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
			`xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId7"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
			`<Relationship Id="rId7" Type="worksheet" Target="/xl/worksheets/first.xml"/></Relationships>`,
		"xl/worksheets/first.xml": sheet,
	}
	if shared != "" {
		parts["xl/sharedStrings.xml"] = shared
	}
	for name, content := range parts {
		file, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(file, content); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestNewAccountsAddresses(t *testing.T) {
	k, err := newAccounts("http://keycloak:8080/realms/open-fimra/", "open-fimra-accounts", "secret")
	if err != nil {
		t.Fatal(err)
	}
	if k.tokenURL != "http://keycloak:8080/realms/open-fimra/protocol/openid-connect/token" ||
		k.adminURL != "http://keycloak:8080/admin/realms/open-fimra" {
		t.Fatalf("got %q and %q", k.tokenURL, k.adminURL)
	}
	if k, _ := newAccounts("https://sign-in.example.invalid/auth/realms/state", "c", "s"); k.adminURL != "https://sign-in.example.invalid/auth/admin/realms/state" {
		t.Fatalf("a path prefix gave %q", k.adminURL)
	}
	if _, err := newAccounts("https://sign-in.example.invalid/", "c", "s"); err == nil {
		t.Fatal("an address without a realm was accepted")
	}
}

func TestReadAccountsSettings(t *testing.T) {
	t.Setenv("FIMRA_ACCOUNTS_CLIENT_ID", "")
	t.Setenv("FIMRA_ACCOUNTS_CLIENT_SECRET", "")
	if k, err := readAccounts("http://127.0.0.1/realms/r"); k != nil || err != nil {
		t.Fatalf("without settings got %v, %v", k, err)
	}
	t.Setenv("FIMRA_ACCOUNTS_CLIENT_SECRET", "secret")
	if _, err := readAccounts("http://127.0.0.1/realms/r"); err == nil {
		t.Fatal("a secret without a client ID was accepted")
	}
	t.Setenv("FIMRA_ACCOUNTS_CLIENT_ID", "open-fimra-accounts")
	if k, err := readAccounts("http://127.0.0.1/realms/r"); err != nil || k.secret != "secret" {
		t.Fatalf("got %v, %v", k, err)
	}
}

// TestAccountsClient checks the calls against a stand-in for Keycloak.
func TestAccountsClient(t *testing.T) {
	var tokens int
	var calls []string
	var saved map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/realms/r/protocol/openid-connect/token" {
			tokens++
			if r.FormValue("grant_type") != "client_credentials" || r.FormValue("client_secret") != "secret" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "token", "expires_in": 300})
			return
		}
		if r.Header.Get("Authorization") != "Bearer token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		calls = append(calls, r.Method+" "+r.URL.RequestURI())
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/admin/realms/r/users":
			var user map[string]any
			_ = json.NewDecoder(r.Body).Decode(&user)
			if user["username"] == "taken" {
				w.WriteHeader(http.StatusConflict)
				return
			}
			credentials := user["credentials"].([]any)[0].(map[string]any)
			if credentials["temporary"] != true || credentials["value"] != "k7mp-2wqa-9tcx" {
				t.Errorf("the first password was sent as %v", credentials)
			}
			w.Header().Set("Location", "http://keycloak/admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11")
			w.WriteHeader(http.StatusCreated)
		case r.Method == http.MethodGet && r.URL.Path == "/admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11":
			_ = json.NewEncoder(w).Encode(map[string]any{"username": "asha.example", "enabled": true, "attributes": map[string]any{"x": []string{"y"}}})
		case r.Method == http.MethodPut && r.URL.Path == "/admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11":
			_ = json.NewDecoder(r.Body).Decode(&saved)
		case r.Method == http.MethodGet && r.URL.Path == "/admin/realms/r/users":
			_ = json.NewEncoder(w).Encode([]map[string]any{{"username": r.URL.Query().Get("username")}})
		case r.URL.Path == "/admin/realms/r/users/missing/logout":
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer server.Close()
	k, err := newAccounts(server.URL+"/realms/r", "open-fimra-accounts", "secret")
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	subject, err := k.create(ctx, "asha.example", "Asha Example", "k7mp-2wqa-9tcx")
	if err != nil || subject != "0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11" {
		t.Fatalf("create gave %q, %v", subject, err)
	}
	if _, err := k.create(ctx, "taken", "Taken", "k7mp-2wqa-9tcx"); !errors.Is(err, errUsernameTaken) {
		t.Fatalf("a taken user ID gave %v", err)
	}
	if err := k.setEnabled(ctx, subject, false); err != nil {
		t.Fatal(err)
	}
	if saved["enabled"] != false || saved["username"] != "asha.example" || saved["attributes"] == nil {
		t.Fatalf("stopping sent %v, which must keep the other fields", saved)
	}
	if found, err := k.exists(ctx, "asha.example"); !found || err != nil {
		t.Fatalf("exists gave %v, %v", found, err)
	}
	if err := k.resetPassword(ctx, subject, "k7mp-2wqa-9tcx"); err != nil {
		t.Fatal(err)
	}
	if err := k.endSessions(ctx, "missing"); !errors.Is(err, errAccountNotFound) {
		t.Fatalf("a missing account gave %v", err)
	}
	if err := k.remove(ctx, subject); err != nil {
		t.Fatal(err)
	}
	if tokens != 1 {
		t.Errorf("the client signed in %d times, want once", tokens)
	}
	want := []string{
		"POST /admin/realms/r/users", "POST /admin/realms/r/users",
		"GET /admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11", "PUT /admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11",
		"GET /admin/realms/r/users?exact=true&briefRepresentation=true&username=asha.example",
		"PUT /admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11/reset-password",
		"POST /admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11/logout",
		"DELETE /admin/realms/r/attack-detection/brute-force/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11",
		"POST /admin/realms/r/users/missing/logout", "DELETE /admin/realms/r/users/0b5c7a3e-3c1d-4f7e-9a51-6d2f0c8b9e11",
	}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls:\n%s", strings.Join(calls, "\n"))
	}
}

// The public demo signs in with the same pages and rules as development.
func TestRealmsShareSignIn(t *testing.T) {
	settings := func(path string) map[string]any {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var realm map[string]any
		if err := json.Unmarshal(data, &realm); err != nil {
			t.Fatal(err)
		}
		kept := map[string]any{}
		for _, key := range []string{"loginTheme", "registrationAllowed", "resetPasswordAllowed", "verifyEmail", "editUsernameAllowed",
			"loginWithEmailAllowed", "rememberMe", "bruteForceProtected", "permanentLockout", "failureFactor", "waitIncrementSeconds",
			"maxFailureWaitSeconds", "minimumQuickLoginWaitSeconds", "quickLoginCheckMilliSeconds", "maxDeltaTimeSeconds",
			"passwordPolicy", "ssoSessionIdleTimeout", "ssoSessionMaxLifespan", "components"} {
			if realm[key] == nil {
				t.Fatalf("%s has no %s", path, key)
			}
			kept[key] = realm[key]
		}
		return kept
	}
	dev := settings("../../deploy/compose/keycloak/open-fimra-realm.json")
	demo := settings("../../deploy/compose/keycloak/demo/open-fimra-demo-realm.json")
	for key, value := range dev {
		if !reflect.DeepEqual(value, demo[key]) {
			t.Errorf("%s differs: %v and %v", key, value, demo[key])
		}
	}
}
