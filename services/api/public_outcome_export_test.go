package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPublicOutcomeSigning(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	const event = "IN-2000-AAAAAAAAAAAAAAAAAAAAAAAAAA"
	snapshot := outcomeSnapshot{
		Kind: "event_outcomes", Issuer: "demo-agency", Sequence: 3, IssuedAt: 962409600,
		Reports: []outcomeRecord{
			{EventID: event, publicOutcome: &publicOutcome{Outcome: "vegetation_fire", VerifiedOn: "2000-06-30"}},
			{EventID: "IN-2000-AAAAAAAAAAAAAAAAAAAAAAAAAE", Retracted: true},
		},
	}
	data, err := signOutcomeSnapshot(snapshot, key)
	if err != nil {
		t.Fatal(err)
	}
	var envelope outcomeEnvelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		t.Fatal(err)
	}
	fingerprint := sha256.Sum256(pub)
	message := append([]byte(outcomeSigningDomain), envelope.Payload...)
	if envelope.Version != 1 || envelope.KeyID != hex.EncodeToString(fingerprint[:]) ||
		!ed25519.Verify(pub, message, envelope.Signature) {
		t.Fatal("could not verify the emitted envelope")
	}
	if !strings.Contains(string(envelope.Payload), `"outcome":"vegetation_fire","verified_on":"2000-06-30"`) ||
		!strings.Contains(string(envelope.Payload), `"retracted":true`) {
		t.Fatalf("signed payload missed the expected fields: %s", envelope.Payload)
	}
	message[len(message)-1] ^= 1
	if ed25519.Verify(pub, message, envelope.Signature) {
		t.Fatal("tampered payload verified")
	}
}

func TestPublicOutcomeVocabulary(t *testing.T) {
	now := time.Date(2000, 6, 30, 0, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		input publicOutcome
		valid bool
	}{
		{publicOutcome{"vegetation_fire", "2000-06-30", "under_1_ha"}, true},
		{publicOutcome{"agricultural_or_controlled", "2000-02-29", "100_ha_or_more"}, true},
		{publicOutcome{"not_vegetation_fire", "2000-02-29", ""}, true},
		{publicOutcome{"unverified", "2000-02-29", ""}, true},
		{publicOutcome{"unverified", "2000-02-29", "100_ha_or_more"}, false},
		{publicOutcome{"vegetation_fire", "2000-07-01", ""}, false},
		{publicOutcome{"vegetation_fire", "2000-06-31", ""}, false},
		{publicOutcome{"vegetation_fire", "2000-06-30", "other"}, false},
		{publicOutcome{"other", "2000-06-30", ""}, false},
	} {
		if test.input.valid(now) != test.valid {
			t.Errorf("valid(%+v) != %v", test.input, test.valid)
		}
	}
}

func TestPublicOutcomeKeyFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "outcome.key")
	if err := outcomeKeygen(path); err != nil {
		t.Fatal(err)
	}
	if _, err := outcomeSigningKey(path); err != nil {
		t.Fatal(err)
	}
	if err := outcomeKeygen(path); err == nil {
		t.Fatal("key generator overwrote a key")
	}
}
