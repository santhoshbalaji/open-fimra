package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
)

// TestPeopleIntegration adds people through the API in a throwaway copy of
// the development realm, signs them in through the real sign-in pages as the
// phone app does, and resets, stops and starts them.
func TestPeopleIntegration(t *testing.T) {
	if os.Getenv("FIMRA_API_INTEGRATION") != "1" {
		t.Skip("Run make api-test-integration with the development stack running and migrated.")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	cfg := loadConfig()
	pool, err := openPool(ctx, cfg.databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := ensureDemoSeed(ctx, pool); err != nil {
		t.Fatalf("load the demo seed: %v", err)
	}
	realm := newTestRealm(ctx, t)
	issuer := realm.base + "/realms/" + realm.name
	provider, err := discoverProvider(ctx, issuer)
	if err != nil {
		t.Fatal(err)
	}
	accounts, err := newAccounts(issuer, "open-fimra-accounts", "accounts-dev")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(newHandler(pool, newAuthenticator(provider, issuer, cfg.audience),
		slog.New(slog.NewTextHandler(testLog{t}, nil)), devOrigins, t.TempDir(), nil, withAccounts(accounts)))
	defer server.Close()
	client := &http.Client{Timeout: 20 * time.Second}
	suffix := rand.Text()[:6]
	lower := strings.ToLower(suffix)

	// The administrator is a state administrator at the root of the demo workspace.
	adminID := realm.addUser(ctx, t, "people.admin."+lower, "admin-password-"+lower)
	var created []string
	t.Cleanup(func() {
		_, err := pool.Exec(context.Background(), `WITH gone AS (
    DELETE FROM role_assignments WHERE user_id IN (SELECT id FROM users WHERE oidc_subject = ANY($1)) RETURNING user_id)
DELETE FROM users WHERE id IN (SELECT user_id FROM gone)`, append(created, adminID))
		if err != nil {
			t.Error(err)
		}
	})
	if _, err := pool.Exec(ctx, `WITH u AS (
    INSERT INTO users (oidc_subject, username, display_name) VALUES ($1, $2, 'Test People Admin') RETURNING id)
INSERT INTO role_assignments (user_id, workspace_id, hierarchy_id, unit_path, role_slug)
SELECT id, 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000010', 'ds', 'state_admin' FROM u`,
		adminID, "people.admin."+lower); err != nil {
		t.Fatal(err)
	}
	adminToken := passwordToken(ctx, t, client, provider.Endpoint().TokenURL, "people.admin."+lower, "admin-password-"+lower)

	const base = "/api/v1/workspaces/demo/people"
	call := func(method, path, token, contentType string, body []byte, want int) []byte {
		t.Helper()
		r, err := http.NewRequestWithContext(ctx, method, server.URL+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", "Bearer "+token)
		if contentType != "" {
			r.Header.Set("Content-Type", contentType)
		}
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		got, _ := io.ReadAll(res.Body)
		if res.StatusCode != want {
			t.Fatalf("%s %s: HTTP %d, want %d: %s", method, path, res.StatusCode, want, got)
		}
		if strings.HasPrefix(path, base) && res.Header.Get("Cache-Control") != "private, no-store" {
			t.Fatalf("%s %s: cache control %q", method, path, res.Header.Get("Cache-Control"))
		}
		return got
	}
	send := func(method, path, token string, body any, want int, into any) {
		t.Helper()
		data, _ := json.Marshal(body)
		if body == nil {
			data = nil
		}
		got := call(method, path, token, "application/json", data, want)
		if into != nil {
			if err := json.Unmarshal(got, into); err != nil {
				t.Fatalf("%s %s: %v: %s", method, path, err, got)
			}
		}
	}
	type listed struct {
		People       []person
		Accounts     bool
		ActiveAdmins int
	}
	find := func(userID string) person {
		t.Helper()
		var page listed
		send("GET", base, adminToken, nil, 200, &page)
		for _, p := range page.People {
			if p.UserID == userID {
				return p
			}
		}
		t.Fatalf("%s is not listed", userID)
		return person{}
	}

	var page listed
	send("GET", base, adminToken, nil, 200, &page)
	if !page.Accounts || page.ActiveAdmins < 1 {
		t.Fatalf("people page: %+v", page)
	}

	// One person: the user ID comes from the name, the first password is shown once.
	var ranger addedPerson
	send("POST", base, adminToken, map[string]string{"name": "Asha Ranger " + suffix, "role": "Range officer",
		"unitPath": "ds.c1.d1.r1"}, 201, &ranger)
	if ranger.Person.UserID != "asha.ranger."+lower || !regexp.MustCompile(`^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$`).MatchString(ranger.Password) {
		t.Fatalf("added person: %+v", ranger)
	}
	var problems struct{ Problems []string }
	send("POST", base, adminToken, map[string]string{"name": "Asha Again", "userId": ranger.Person.UserID, "role": "field_staff",
		"unitPath": "ds.c1.d1.r1.b01"}, 422, &problems)
	if len(problems.Problems) != 1 || !strings.Contains(problems.Problems[0], "used already") {
		t.Fatalf("taken user ID: %+v", problems)
	}

	// Many at once: the template, a check with plain problems per row, then the good rows.
	template := call("GET", base+"/template/xlsx", adminToken, "", nil, 200)
	if sheet, err := readXLSX(template); err != nil || strings.Join(sheet[0], ",") != strings.Join(peopleColumns, ",") {
		t.Fatalf("template: %v %v", sheet, err)
	}
	sheet, err := writeXLSX([]xlsxSheet{{name: "People", rows: [][]string{peopleColumns,
		{"Bina Guard " + suffix, "", "Field staff", "ds.c1.d1.r1.b01", "98765 43210"},
		{"Chandra Guard " + suffix, "", "field_staff", "ds.c1.d1.r2.b05", ""},
		{"Nobody", "", "Ranger", "Nowhere", "12"},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	var form bytes.Buffer
	upload := multipart.NewWriter(&form)
	part, _ := upload.CreateFormFile("file", "people.xlsx")
	part.Write(sheet)
	upload.Close()
	var checked struct{ Rows []checkedPerson }
	if err := json.Unmarshal(call("POST", base+"/check", adminToken, upload.FormDataContentType(), form.Bytes(), 200), &checked); err != nil {
		t.Fatal(err)
	}
	if len(checked.Rows) != 3 || len(checked.Rows[0].Problems) != 0 || len(checked.Rows[1].Problems) != 0 ||
		len(checked.Rows[2].Problems) != 3 || checked.Rows[2].Row != 4 {
		t.Fatalf("checked rows: %+v", checked.Rows)
	}
	var rows []personRequest
	for _, c := range checked.Rows {
		rows = append(rows, personRequest{Name: c.Name, UserID: c.UserID, Role: c.Role, UnitPath: c.UnitPath, Phone: c.Phone})
	}
	var batch struct {
		Added   []addedPerson
		Skipped []checkedPerson
	}
	send("POST", base+"/batch", adminToken, map[string]any{"rows": rows}, 200, &batch)
	if len(batch.Added) != 2 || len(batch.Skipped) != 1 || batch.Skipped[0].Row != 4 {
		t.Fatalf("batch: %+v", batch)
	}
	bina, chandra := batch.Added[0], batch.Added[1]
	for _, p := range []addedPerson{ranger, bina, chandra} {
		created = append(created, realm.subject(ctx, t, p.Person.UserID))
	}

	// The first sign-in asks for a new password, then the person has their role.
	rangerPassword := "river tea garden " + lower
	signIn := realm.signIn(ctx, t, ranger.Person.UserID, ranger.Password, rangerPassword)
	if !signIn.askedNewPassword || signIn.token == "" {
		t.Fatalf("first sign-in: %+v", signIn)
	}
	var me meResponse
	send("GET", "/api/v1/me", signIn.token, nil, 200, &me)
	if len(me.RoleAssignments) != 1 || me.RoleAssignments[0].Role != "range_officer" || me.RoleAssignments[0].Unit.Path != "ds.c1.d1.r1" {
		t.Fatalf("range officer's roles: %+v", me.RoleAssignments)
	}
	rangerToken := signIn.token
	if find(ranger.Person.UserID).LastSeenAt == nil || find(chandra.Person.UserID).LastSeenAt != nil {
		t.Fatal("the list does not say who has signed in")
	}
	call("GET", base, rangerToken, "", nil, 403)

	// Nobody changes their own account here.
	adminPerson := find("people.admin." + lower)
	send("POST", base+"/"+adminPerson.ID+"/stop", adminToken, nil, 403, nil)
	send("POST", base+"/"+adminPerson.ID+"/reset", adminToken, nil, 403, nil)
	send("PUT", base+"/"+adminPerson.ID, adminToken, map[string]string{"role": "field_staff", "unitPath": "ds.c1.d1.r1.b01"}, 403, nil)

	// A reset makes a new first password; the old one stops working.
	var reset struct{ Password string }
	send("POST", base+"/"+ranger.Person.ID+"/reset", adminToken, nil, 200, &reset)
	if got := realm.signIn(ctx, t, ranger.Person.UserID, rangerPassword, ""); got.token != "" || !strings.Contains(got.page, "Wrong user ID or password") {
		t.Fatalf("old password after a reset: %+v", got.token != "")
	}
	if got := realm.signIn(ctx, t, ranger.Person.UserID, reset.Password, rangerPassword+" again"); !got.askedNewPassword || got.token == "" {
		t.Fatal("the reset password did not ask for a new one")
	}

	// An account shared with a workspace the caller does not administer is not theirs to change.
	var elsewhere string
	if err := pool.QueryRow(ctx, `WITH w AS (
    INSERT INTO workspaces (slug, name) VALUES ($1, 'Other test workspace') RETURNING id
), h AS (
    INSERT INTO hierarchies (workspace_id, slug, name, kind) SELECT id, 'territorial', 'Territorial', 'territorial' FROM w RETURNING id, workspace_id
), l AS (
    INSERT INTO hierarchy_levels (hierarchy_id, depth, slug, labels) SELECT id, 0, 'state', '{"en":"State"}' FROM h
), u AS (
    INSERT INTO units (hierarchy_id, depth, code, name, path) SELECT id, 0, 'OS', 'Other State', 'os' FROM h
), a AS (
    INSERT INTO role_assignments (user_id, workspace_id, hierarchy_id, unit_path, role_slug)
    SELECT $2::uuid, workspace_id, id, 'os', 'state_admin' FROM h
) SELECT id::text FROM w`, "people-"+lower, bina.Person.ID).Scan(&elsewhere); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `DELETE FROM hierarchies WHERE workspace_id = $1::uuid`, elsewhere); err != nil {
			t.Error(err)
		}
		if _, err := pool.Exec(context.Background(), `DELETE FROM workspaces WHERE id = $1::uuid`, elsewhere); err != nil {
			t.Error(err)
		}
	})
	for _, action := range []string{"reset", "stop"} {
		send("POST", base+"/"+bina.Person.ID+"/"+action, adminToken, nil, 403, nil)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM role_assignments WHERE workspace_id = $1::uuid`, elsewhere); err != nil {
		t.Fatal(err)
	}

	// Stopping refuses the API at once and the sign-in pages; starting again lets the person back in.
	send("POST", base+"/"+bina.Person.ID+"/sign-out", adminToken, nil, 409, nil)
	var stopped person
	send("POST", base+"/"+ranger.Person.ID+"/stop", adminToken, nil, 200, &stopped)
	if !stopped.Stopped {
		t.Fatalf("stopped: %+v", stopped)
	}
	var refused struct{ Code string }
	send("GET", "/api/v1/me", rangerToken, nil, 401, &refused)
	if refused.Code != "account_stopped" {
		t.Fatalf("stopped account: %+v", refused)
	}
	if got := realm.signIn(ctx, t, ranger.Person.UserID, rangerPassword+" again", ""); got.token != "" ||
		!strings.Contains(got.page, "This account is stopped") {
		t.Fatal("a stopped account signed in")
	}
	send("POST", base+"/"+ranger.Person.ID+"/sign-out", adminToken, nil, 200, nil)
	send("POST", base+"/"+ranger.Person.ID+"/start", adminToken, nil, 200, nil)
	if got := realm.signIn(ctx, t, ranger.Person.UserID, rangerPassword+" again", ""); got.token == "" || got.askedNewPassword {
		t.Fatal("a started account cannot sign in")
	}

	// A change of name, role and unit replaces the person's role.
	var changed person
	send("PUT", base+"/"+bina.Person.ID, adminToken, map[string]string{"name": "Bina Ranger " + suffix, "role": "range_officer",
		"unitPath": "ds.c1.d1.r2"}, 200, &changed)
	if changed.Name != "Bina Ranger "+suffix || len(changed.Roles) != 1 || changed.Roles[0].Role != "range_officer" ||
		changed.Roles[0].UnitPath != "ds.c1.d1.r2" || changed.Phone == nil || *changed.Phone != "98765 43210" {
		t.Fatalf("changed: %+v", changed)
	}

	// Everything is audited, and no password is.
	var audit map[string]int
	var details string
	if err := pool.QueryRow(ctx, `SELECT jsonb_object_agg(action, n), string_agg(d, ' ') FROM (
    SELECT action, count(*) n, string_agg(details::text, ' ') d FROM audit_log WHERE actor_id = $1 GROUP BY action) x`,
		adminID).Scan(&audit, &details); err != nil {
		t.Fatal(err)
	}
	want := map[string]int{"person.create": 3, "person.reset_password": 1, "person.stop": 1, "person.start": 1,
		"person.end_sessions": 1, "person.update": 1}
	if fmt.Sprint(audit) != fmt.Sprint(want) {
		t.Fatalf("audit: %v, want %v", audit, want)
	}
	for _, secret := range []string{ranger.Password, bina.Password, chandra.Password, reset.Password, rangerPassword} {
		if strings.Contains(details, secret) {
			t.Fatal("a password is in the audit log")
		}
	}
}

// testRealm is a copy of the development realm made for one test run, so the
// test never changes the realm other worktrees sign in to.
type testRealm struct {
	base, name, adminToken string
	client                 *http.Client
}

func newTestRealm(ctx context.Context, t *testing.T) testRealm {
	t.Helper()
	base := os.Getenv("FIMRA_TEST_KEYCLOAK_URL")
	if base == "" {
		t.Fatal("Set FIMRA_TEST_KEYCLOAK_URL and the Keycloak administrator; make api-test-integration does.")
	}
	r := testRealm{base: base, name: "people-" + strings.ToLower(rand.Text()[:8]), client: &http.Client{Timeout: 30 * time.Second}}
	r.adminToken = passwordToken(ctx, t, r.client, base+"/realms/master/protocol/openid-connect/token",
		os.Getenv("FIMRA_TEST_KEYCLOAK_ADMIN"), os.Getenv("FIMRA_TEST_KEYCLOAK_ADMIN_PASSWORD"), "admin-cli")
	data, err := os.ReadFile("../../deploy/compose/keycloak/open-fimra-realm.json")
	if err != nil {
		t.Fatal(err)
	}
	var realm map[string]any
	if err := json.Unmarshal(data, &realm); err != nil {
		t.Fatal(err)
	}
	realm["realm"] = r.name
	// User IDs are unique across realms, so the copy gets its own.
	for _, user := range realm["users"].([]any) {
		delete(user.(map[string]any), "id")
	}
	r.admin(ctx, t, "POST", "/admin/realms", realm, 201, nil)
	t.Cleanup(func() { r.admin(context.Background(), t, "DELETE", "/admin/realms/"+r.name, nil, 204, nil) })
	return r
}

func (r testRealm) admin(ctx context.Context, t *testing.T, method, path string, body any, want int, into any) http.Header {
	t.Helper()
	var data io.Reader
	if body != nil {
		encoded, _ := json.Marshal(body)
		data = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+path, data)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+r.adminToken)
	req.Header.Set("Content-Type", "application/json")
	res, err := r.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != want {
		got, _ := io.ReadAll(res.Body)
		t.Fatalf("Keycloak %s %s: HTTP %d, want %d: %s", method, path, res.StatusCode, want, got)
	}
	if into != nil {
		if err := json.NewDecoder(res.Body).Decode(into); err != nil {
			t.Fatal(err)
		}
	}
	return res.Header
}

// addUser makes a user with a lasting password and returns its subject.
func (r testRealm) addUser(ctx context.Context, t *testing.T, username, password string) string {
	t.Helper()
	header := r.admin(ctx, t, "POST", "/admin/realms/"+r.name+"/users", map[string]any{"username": username, "enabled": true,
		"firstName": "Test", "credentials": []map[string]any{{"type": "password", "value": password, "temporary": false}}}, 201, nil)
	return header.Get("Location")[strings.LastIndex(header.Get("Location"), "/")+1:]
}

func (r testRealm) subject(ctx context.Context, t *testing.T, username string) string {
	t.Helper()
	var users []struct{ ID string }
	r.admin(ctx, t, "GET", "/admin/realms/"+r.name+"/users?exact=true&username="+url.QueryEscape(username), nil, 200, &users)
	if len(users) != 1 {
		t.Fatalf("%s is not in the realm", username)
	}
	return users[0].ID
}

type pagesSignIn struct {
	askedNewPassword bool
	token, page      string
}

var formAction = regexp.MustCompile(`<form id="(kc-form-login|kc-passwd-update-form)" action="([^"]+)"`)

// signIn goes through the sign-in pages as the phone app does: the
// authorization code flow with PKCE for the mobile client. When the pages ask
// for a new password, it chooses newPassword. Without a code, it returns the
// last page.
func (r testRealm) signIn(ctx context.Context, t *testing.T, username, password, newPassword string) pagesSignIn {
	t.Helper()
	const redirect = "http://127.0.0.1:4300/auth.html"
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Timeout: 20 * time.Second, Jar: jar, CheckRedirect: func(req *http.Request, _ []*http.Request) error {
		if strings.HasPrefix(req.URL.String(), redirect) {
			return http.ErrUseLastResponse
		}
		return nil
	}}
	verifier := rand.Text() + rand.Text()
	challenge := sha256.Sum256([]byte(verifier))
	realmURL := r.base + "/realms/" + r.name + "/protocol/openid-connect"
	page := func(res *http.Response, err error) (string, string) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		if location, _ := res.Location(); location != nil && strings.HasPrefix(location.String(), redirect) {
			return "", location.Query().Get("code")
		}
		return string(body), ""
	}
	body, _ := page(browser.Get(realmURL + "/auth?" + url.Values{"client_id": {"open-fimra-mobile"}, "redirect_uri": {redirect},
		"response_type": {"code"}, "scope": {"openid"}, "state": {"test"}, "code_challenge_method": {"S256"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])}}.Encode()))
	var result pagesSignIn
	fields := url.Values{"username": {username}, "password": {password}, "credentialId": {""}}
	for range 2 {
		form := formAction.FindStringSubmatch(body)
		if form == nil {
			t.Fatalf("no sign-in form: %.300s", body)
		}
		var code string
		body, code = page(browser.PostForm(html.UnescapeString(form[2]), fields))
		if code != "" {
			result.token = exchangeCode(ctx, t, browser, realmURL+"/token", redirect, code, verifier)
			return result
		}
		if !strings.Contains(body, `id="kc-passwd-update-form"`) || newPassword == "" {
			break
		}
		result.askedNewPassword = true
		fields = url.Values{"password-new": {newPassword}, "password-confirm": {newPassword}, "logout-sessions": {"on"}}
	}
	result.page = body
	return result
}

func exchangeCode(ctx context.Context, t *testing.T, client *http.Client, tokenURL, redirect, code, verifier string) string {
	t.Helper()
	req, _ := http.NewRequestWithContext(ctx, "POST", tokenURL, strings.NewReader(url.Values{"grant_type": {"authorization_code"},
		"client_id": {"open-fimra-mobile"}, "redirect_uri": {redirect}, "code": {code}, "code_verifier": {verifier}}.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return readToken(t, client, req)
}

// passwordToken signs in with a password grant, by default as the
// development command-line client.
func passwordToken(ctx context.Context, t *testing.T, client *http.Client, tokenURL, username, password string, clientID ...string) string {
	t.Helper()
	id := "open-fimra-dev-cli"
	if len(clientID) > 0 {
		id = clientID[0]
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", tokenURL, strings.NewReader(url.Values{"grant_type": {"password"},
		"client_id": {id}, "username": {username}, "password": {password}}.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return readToken(t, client, req)
}

func readToken(t *testing.T, client *http.Client, req *http.Request) string {
	t.Helper()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var token struct {
		AccessToken string `json:"access_token"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&token) != nil || token.AccessToken == "" {
		t.Fatalf("sign-in at %s returned HTTP %d", req.URL.Path, res.StatusCode)
	}
	return token.AccessToken
}
