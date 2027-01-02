package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"sync"
	"time"
)

// accounts makes and manages sign-in accounts in the identity provider's
// realm through the Keycloak admin REST API. The API signs in as its own
// confidential client, whose service account holds only the realm's
// manage-users, view-users and query-users roles. Passwords pass through on
// their way to Keycloak and are never stored or logged here.
type accounts struct {
	tokenURL, adminURL string
	clientID, secret   string
	client             *http.Client
	mu                 sync.Mutex
	token              string
	tokenExpires       time.Time
}

var (
	errUsernameTaken   = errors.New("the user ID is taken")
	errAccountNotFound = errors.New("the account was not found")
	// errPasswordRejected means the realm's password rules refused a new password.
	errPasswordRejected = errors.New("the password was refused")
)

// readAccounts reads FIMRA_ACCOUNTS_CLIENT_ID and FIMRA_ACCOUNTS_CLIENT_SECRET
// or FIMRA_ACCOUNTS_CLIENT_SECRET_FILE. Without them the feature is off and
// accounts are managed in the identity provider itself.
func readAccounts(realmURL string) (*accounts, error) {
	clientID := strings.TrimSpace(os.Getenv("FIMRA_ACCOUNTS_CLIENT_ID"))
	secret, file := os.Getenv("FIMRA_ACCOUNTS_CLIENT_SECRET"), os.Getenv("FIMRA_ACCOUNTS_CLIENT_SECRET_FILE")
	if clientID == "" && secret == "" && file == "" {
		return nil, nil
	}
	if clientID == "" {
		return nil, errors.New("FIMRA_ACCOUNTS_CLIENT_ID is required with an accounts client secret")
	}
	secret, err := secretSetting("FIMRA_ACCOUNTS_CLIENT_SECRET")
	if err != nil {
		return nil, err
	}
	return newAccounts(realmURL, clientID, secret)
}

// newAccounts takes the realm's address, such as
// http://127.0.0.1:18180/realms/open-fimra, which can be the provider's
// private address when its issuer is a public one.
func newAccounts(realmURL, clientID, secret string) (*accounts, error) {
	u, err := url.Parse(strings.TrimRight(realmURL, "/"))
	realm := path.Base(u.Path)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || path.Base(path.Dir(u.Path)) != "realms" || realm == "" {
		return nil, fmt.Errorf("the accounts feature needs a Keycloak realm address ending in /realms/<name>, not %q", realmURL)
	}
	base := *u
	base.Path = path.Dir(path.Dir(u.Path))
	return &accounts{
		tokenURL: u.String() + "/protocol/openid-connect/token",
		adminURL: strings.TrimRight(base.String(), "/") + "/admin/realms/" + url.PathEscape(realm),
		clientID: clientID, secret: secret,
		client: &http.Client{Timeout: 10 * time.Second},
	}, nil
}

func (k *accounts) accessToken(ctx context.Context) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.token != "" && time.Now().Before(k.tokenExpires) {
		return k.token, nil
	}
	form := url.Values{"grant_type": {"client_credentials"}, "client_id": {k.clientID}, "client_secret": {k.secret}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, k.tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := k.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("reach the sign-in server: %w", err)
	}
	defer res.Body.Close()
	var token struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&token) != nil || token.AccessToken == "" {
		return "", fmt.Errorf("the sign-in server refused the accounts client with HTTP %d", res.StatusCode)
	}
	k.token = token.AccessToken
	k.tokenExpires = time.Now().Add(time.Duration(max(token.ExpiresIn-30, 0)) * time.Second)
	return k.token, nil
}

// call sends one admin request. It returns the response's Location header.
func (k *accounts) call(ctx context.Context, method, route string, body, into any) (string, error) {
	token, err := k.accessToken(ctx)
	if err != nil {
		return "", err
	}
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return "", err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, k.adminURL+route, reader)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := k.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("reach the sign-in server: %w", err)
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusConflict:
		return "", errUsernameTaken
	case res.StatusCode == http.StatusNotFound:
		return "", errAccountNotFound
	case res.StatusCode == http.StatusBadRequest && strings.HasSuffix(route, "/reset-password"):
		return "", errPasswordRejected
	case res.StatusCode >= 300:
		// The body can repeat what was sent, so only the status is kept.
		return "", fmt.Errorf("the sign-in server answered %s %s with HTTP %d", method, path.Dir(route), res.StatusCode)
	}
	if into != nil {
		if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(into); err != nil {
			return "", fmt.Errorf("read the sign-in server's answer: %w", err)
		}
	}
	return res.Header.Get("Location"), nil
}

type keycloakCredential struct {
	Type      string `json:"type"`
	Value     string `json:"value"`
	Temporary bool   `json:"temporary"`
}

// create makes an enabled account whose first password is temporary, so
// Keycloak asks for a new one at the first sign-in. It returns the subject.
func (k *accounts) create(ctx context.Context, username, name, password string) (string, error) {
	location, err := k.call(ctx, http.MethodPost, "/users", map[string]any{
		"username": username, "firstName": name, "enabled": true,
		"credentials":     []keycloakCredential{{Type: "password", Value: password, Temporary: true}},
		"requiredActions": []string{"UPDATE_PASSWORD"},
	}, nil)
	if err != nil {
		return "", err
	}
	subject := path.Base(location)
	if !uuidPattern.MatchString(subject) {
		return "", errors.New("the sign-in server did not return the new account's ID")
	}
	return subject, nil
}

func (k *accounts) remove(ctx context.Context, subject string) error {
	_, err := k.call(ctx, http.MethodDelete, "/users/"+url.PathEscape(subject), nil, nil)
	if errors.Is(err, errAccountNotFound) {
		return nil
	}
	return err
}

// exists reports whether the realm has an account with exactly this user ID.
func (k *accounts) exists(ctx context.Context, username string) (bool, error) {
	var found []struct {
		Username string `json:"username"`
	}
	_, err := k.call(ctx, http.MethodGet, "/users?exact=true&briefRepresentation=true&username="+url.QueryEscape(username), nil, &found)
	return len(found) > 0, err
}

// update changes the name or whether the account can sign in. The account is
// read first, because Keycloak replaces the fields a PUT leaves out.
func (k *accounts) update(ctx context.Context, subject string, change func(map[string]any)) error {
	var user map[string]any
	route := "/users/" + url.PathEscape(subject)
	if _, err := k.call(ctx, http.MethodGet, route, nil, &user); err != nil {
		return err
	}
	change(user)
	_, err := k.call(ctx, http.MethodPut, route, user, nil)
	return err
}

func (k *accounts) rename(ctx context.Context, subject, name string) error {
	return k.update(ctx, subject, func(user map[string]any) { user["firstName"], user["lastName"] = name, "" })
}

func (k *accounts) setEnabled(ctx context.Context, subject string, enabled bool) error {
	return k.update(ctx, subject, func(user map[string]any) { user["enabled"] = enabled })
}

// resetPassword sets a new temporary password and signs the account out
// everywhere, because the old password may be known to someone else. It also
// clears a lock from too many wrong tries, so the person can sign in at once.
func (k *accounts) resetPassword(ctx context.Context, subject, password string) error {
	route := "/users/" + url.PathEscape(subject)
	if _, err := k.call(ctx, http.MethodPut, route+"/reset-password",
		keycloakCredential{Type: "password", Value: password, Temporary: true}, nil); err != nil {
		return err
	}
	if err := k.endSessions(ctx, subject); err != nil {
		return err
	}
	_, err := k.call(ctx, http.MethodDelete, "/attack-detection/brute-force/users/"+url.PathEscape(subject), nil, nil)
	if errors.Is(err, errAccountNotFound) {
		return nil
	}
	return err
}

// endSessions signs the account out everywhere, on the web and on phones.
func (k *accounts) endSessions(ctx context.Context, subject string) error {
	_, err := k.call(ctx, http.MethodPost, "/users/"+url.PathEscape(subject)+"/logout", nil, nil)
	return err
}
