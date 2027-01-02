package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/santhoshbalaji/open-fimra/services/api/internal/db"
)

type api struct {
	pool            *pgxpool.Pool
	queries         *db.Queries
	logger          *slog.Logger
	reader          ingestDB
	uploadDir       string
	exports         exportSettings
	attachments     attachmentSettings
	feedDB          feedDB
	jobs            *river.Client[pgx.Tx]
	emailEnabled    bool
	setup           *setupGuard
	secrets         *settingsCipher
	firms           *firmsKeys
	push            pushSettings
	feedbackChoices feedbackChoices
	feedbackSenders map[string]feedbackSender
	// accounts is nil when accounts are managed in the sign-in server itself.
	accounts *accounts
	// fireMap is the public Fire Map, or nil when this server is set up without it.
	fireMap *publicFeed
	// now is the clock for feed health. It is nil outside tests.
	now func() time.Time
}

func newHandler(pool *pgxpool.Pool, auth authenticator, logger *slog.Logger, origins, uploadDir string, jobs *river.Client[pgx.Tx], options ...func(*api)) http.Handler {
	a := api{pool: pool, queries: db.New(pool), logger: logger, reader: pool, uploadDir: uploadDir, feedDB: pool, jobs: jobs, emailEnabled: auth.emailEnabled}
	for _, option := range options {
		option(&a)
	}
	return a.handler(auth, origins)
}

func (a api) handler(auth authenticator, origins string) http.Handler {
	router := chi.NewRouter()
	router.Use(allowOrigins(origins))
	a.mountProbes(router)
	// Every signed-in core API call also checks the calling device, so a
	// wiped phone is told to wipe on its next contact.
	signedIn := router.With(auth.require, a.deviceGate)
	authed := signedIn.With(a.stateWorkspaceOnly, a.limitWorkspaceWrites)
	authed.Get("/api/v1/me", a.me)
	authed.Get("/api/v1/setup", a.setupInfo)
	authed.Post("/api/v1/setup/bootstrap", a.bootstrap)
	authed.Get("/api/v1/workspaces/{slug}/setup", a.setupState)
	authed.Post("/api/v1/workspaces/{slug}/setup/hierarchy", a.setupHierarchy)
	authed.Post("/api/v1/workspaces/{slug}/setup/steps/{step}", a.setupStepUpdate)
	authed.Post("/api/v1/workspaces/{slug}/setup/finish", a.setupFinish)
	authed.Post("/api/v1/workspaces/{slug}/setup/reopen", a.setupFinish)
	authed.Get("/api/v1/workspaces/{slug}/setup/units", a.setupUnits)
	authed.Get("/api/v1/setup/states", a.setupStates)
	authed.Get("/api/v1/workspaces/{slug}/units", a.listUnits)
	authed.Post("/api/v1/workspaces/{slug}/units", a.addUnits)
	authed.Post("/api/v1/workspaces/{slug}/units/check", a.checkUnitRows)
	authed.Post("/api/v1/workspaces/{slug}/units/batch", a.addUnits)
	authed.Post("/api/v1/workspaces/{slug}/units/districts", a.loadDistricts)
	authed.Put("/api/v1/workspaces/{slug}/units/levels", a.renameLevels)
	authed.Get("/api/v1/workspaces/{slug}/units/template/{format:xlsx|csv}", a.unitsTemplate)
	authed.Put("/api/v1/workspaces/{slug}/units/{id:[0-9]+}", a.changeUnit)
	authed.Post("/api/v1/workspaces/{slug}/units/{id:[0-9]+}/close", a.changeUnit)
	authed.Get("/api/v1/workspaces/{slug}/fire-data", a.fireData)
	authed.Get("/api/v1/workspaces/{slug}/official-messages", a.officialMessageForm)
	authed.Post("/api/v1/workspaces/{slug}/official-messages", a.addOfficialMessage)
	authed.Put("/api/v1/workspaces/{slug}/fire-data", a.fireData)
	authed.Get("/api/v1/workspaces/{slug}/settings/firms", a.firmsSettings)
	authed.Put("/api/v1/workspaces/{slug}/settings/firms", a.firmsSettings)
	authed.Delete("/api/v1/workspaces/{slug}/settings/firms", a.firmsSettings)
	authed.Post("/api/v1/workspaces/{slug}/settings/firms/test", a.firmsTest)
	authed.Get("/api/v1/workspaces/{slug}/invitations", a.invitations)
	authed.Post("/api/v1/workspaces/{slug}/invitations", a.invitations)
	authed.Delete("/api/v1/workspaces/{slug}/invitations/{id}", a.invitations)
	authed.Get("/api/v1/notifications", a.notifications)
	authed.Post("/api/v1/notifications/read-all", a.readAllNotifications)
	authed.Post("/api/v1/notifications/{id}/read", a.notifications)
	authed.Get("/api/v1/notifications/preferences", a.notificationPreferences)
	authed.Post("/api/v1/notifications/preferences", a.notificationPreferences)
	authed.Get("/api/v1/workspaces/{slug}/notification-rules", a.notificationRules)
	authed.Post("/api/v1/workspaces/{slug}/notification-rules", a.notificationRules)
	authed.Get("/api/v1/workspaces/{slug}/possible-fires", a.lsasafWatches)
	authed.Get("/api/v1/workspaces/{slug}/alerts", a.alerts)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}", a.alerts)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/assignment", a.alertAssignment)
	authed.Post("/api/v1/workspaces/{slug}/alerts/{id}/assignment", a.alertAssignment)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/support", a.alertAssignment)
	authed.Post("/api/v1/workspaces/{slug}/alerts/{id}/support", a.alertAssignment)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/lead", a.alertLead)
	authed.Post("/api/v1/workspaces/{slug}/alerts/{id}/lead", a.alertLead)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/context", a.alertContext)
	authed.Get("/api/v1/workspaces/{slug}/work", a.work)
	authed.Get("/api/v1/workspaces/{slug}/settings/cases", a.caseSettings)
	authed.Put("/api/v1/workspaces/{slug}/settings/cases", a.caseSettings)
	authed.Get("/api/v1/workspaces/{slug}/settings/duty", a.dutyRoster)
	authed.Post("/api/v1/workspaces/{slug}/settings/duty", a.dutyRoster)
	authed.Delete("/api/v1/workspaces/{slug}/settings/duty/{id}", a.dutyRoster)
	authed.Get("/api/v1/workspaces/{slug}/settings/dispatch-rules", a.dispatchRules)
	authed.Post("/api/v1/workspaces/{slug}/settings/dispatch-rules", a.dispatchRules)
	authed.Put("/api/v1/workspaces/{slug}/settings/dispatch-rules/{id}/end", a.endDispatchRule)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/history", a.workflow)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/source-feedback", a.alertSourceFeedback)
	authed.Post("/api/v1/workspaces/{slug}/alerts/{id}/source-feedback", a.alertSourceFeedback)
	authed.Post("/api/v1/workspaces/{slug}/alerts/{id}/steps", a.workflow)
	authed.Get("/api/v1/workspaces/{slug}/incidents", a.incidents)
	authed.Get("/api/v1/workspaces/{slug}/incidents/{id}", a.incidents)
	authed.Get("/api/v1/workspaces/{slug}/incidents/{id}/history", a.incidentWorkflow)
	authed.Put("/api/v1/workspaces/{slug}/incidents/{id}/public-events/{event}", a.reviewIncidentPublicEvent)
	authed.Put("/api/v1/workspaces/{slug}/incidents/{id}/public-events/{event}/outcome", a.incidentPublicOutcome)
	authed.Delete("/api/v1/workspaces/{slug}/incidents/{id}/public-events/{event}/outcome", a.incidentPublicOutcome)
	authed.Post("/api/v1/workspaces/{slug}/incidents/{id}/steps", a.incidentWorkflow)
	authed.Post("/api/v1/workspaces/{slug}/incidents/{id}/membership", a.incidentMembership)
	authed.Get("/api/v1/workspaces/{slug}/settings/incidents", a.incidentSettings)
	authed.Put("/api/v1/workspaces/{slug}/settings/incidents", a.incidentSettings)
	authed.Get("/api/v1/workspaces/{slug}/settings/outcome-sharing", a.outcomeSharingSettings)
	authed.Put("/api/v1/workspaces/{slug}/settings/outcome-sharing", a.outcomeSharingSettings)
	authed.Get("/api/v1/workspaces/{slug}/settings/incident-response", a.incidentResponseSettings)
	authed.Put("/api/v1/workspaces/{slug}/settings/incident-response", a.incidentResponseSettings)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/forms", a.alertForms)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/submissions", a.submissions)
	authed.Post("/api/v1/workspaces/{slug}/alerts/{id}/submissions", a.submissions)
	authed.Put("/api/v1/workspaces/{slug}/alerts/{id}/attachments/{attachment}", a.uploadAttachment)
	authed.Get("/api/v1/workspaces/{slug}/alerts/{id}/attachments/{attachment}", a.attachmentReceipt)
	authed.Get("/api/v1/workspaces/{slug}/offline-reference", a.offlineReference)
	authed.Get("/api/v1/workspaces/{slug}/attachments/{attachment}", a.downloadAttachment)
	authed.Get("/api/v1/workspaces/{slug}/operations-records", a.operationsRecords)
	authed.Post("/api/v1/workspaces/{slug}/operations-records", a.operationsRecords)
	authed.Get("/api/v1/workspaces/{slug}/operations-records/options", a.operationsOptions)
	authed.Get("/api/v1/workspaces/{slug}/operations-records/{record}", a.operationsRecords)
	authed.Post("/api/v1/workspaces/{slug}/operations-records/{record}/submissions", a.operationsSubmission)
	authed.Put("/api/v1/workspaces/{slug}/operations-records/{record}/alerts/{alert}", a.operationsBurnAlert)
	authed.Put("/api/v1/workspaces/{slug}/operations-records/{record}/attachments/{attachment}", a.uploadAttachment)
	authed.Get("/api/v1/workspaces/{slug}/operations-records/{record}/attachments/{attachment}", a.attachmentReceipt)
	authed.Put("/api/v1/workspaces/{slug}/referral-grants", a.referralGrant)
	authed.Delete("/api/v1/workspaces/{slug}/referral-grants", a.referralGrant)
	authed.Get("/api/v1/workspaces/{slug}/submissions", a.submissionList)
	authed.Get("/api/v1/workspaces/{slug}/submissions/{submission}", a.submission)
	authed.Post("/api/v1/workspaces/{slug}/submissions/{submission}/approval", a.approve)
	authed.Get("/api/v1/workspaces/{slug}/forms", a.forms)
	authed.Post("/api/v1/workspaces/{slug}/forms", a.forms)
	authed.Get("/api/v1/workspaces/{slug}/forms/{form}/versions/{version}", a.forms)
	authed.Put("/api/v1/workspaces/{slug}/forms/{form}/versions/{version}", a.forms)
	authed.Post("/api/v1/workspaces/{slug}/forms/{form}/versions/{version}/publish", a.publishForm)
	authed.Put("/api/v1/workspaces/{slug}/forms/{form}/assignments/{step}", a.formAssignment)
	authed.Delete("/api/v1/workspaces/{slug}/forms/{form}/assignments/{step}", a.formAssignment)
	authed.Get("/api/v1/workspaces/{slug}/starter-pack", a.starterPack)
	authed.Post("/api/v1/workspaces/{slug}/starter-pack", a.starterPack)
	authed.Post("/api/v1/workspaces/{slug}/manual-fire-reports", a.manualFireReport)
	authed.Post("/api/v1/workspaces/{slug}/fire-intake", a.fireIntake)
	authed.Get("/api/v1/workspaces/{slug}", a.workspaceMap)
	authed.Get("/api/v1/workspaces/{slug}/tiles/reference/{z}/{x}/{y}", a.referenceTile)
	authed.Get("/api/v1/workspaces/{slug}/tiles/detections/{z}/{x}/{y}", a.detectionTile)
	authed.Get("/api/v1/workspaces/{slug}/map/districts", a.landDistricts)
	authed.Get("/api/v1/workspaces/{slug}/tiles/land/{kind}/{z}/{x}/{y}", a.landPicture)
	authed.Get("/api/v1/workspaces/{slug}/layer-imports", a.layerCatalog)
	authed.Post("/api/v1/workspaces/{slug}/layer-imports", a.uploadLayer)
	authed.Get("/api/v1/workspaces/{slug}/layer-imports/{version}", a.layerDraft)
	authed.Get("/api/v1/workspaces/{slug}/summary", a.summary)
	authed.Get("/api/v1/workspaces/{slug}/feeds", a.feeds)
	authed.Get("/api/v1/workspaces/{slug}/daily-returns", a.dailyReturns)
	authed.Post("/api/v1/workspaces/{slug}/daily-returns", a.dailyReturns)
	authed.Post("/api/v1/workspaces/{slug}/daily-return-policy", a.dailyReturnPolicy)
	authed.Get("/api/v1/workspaces/{slug}/state-extracts", a.stateExtracts)
	authed.Post("/api/v1/workspaces/{slug}/state-extracts", a.stateExtracts)
	authed.Post("/api/v1/workspaces/{slug}/state-extracts/settings", a.stateExtractSettings)
	authed.Post("/api/v1/workspaces/{slug}/state-extracts/validate", a.stateExtractValidate)
	authed.Get("/api/v1/workspaces/{slug}/state-extracts/keys/{keyId}", a.stateExtractPublicKey)
	authed.Get("/api/v1/workspaces/{slug}/state-extracts/{id}/{kind}", a.stateExtractFile)
	authed.Get("/api/v1/workspaces/{slug}/situation-report", a.situationReport)
	authed.Get("/api/v1/workspaces/{slug}/situation-report/units", a.reportUnits)
	authed.Post("/api/v1/workspaces/{slug}/situation-reports", a.createSituationReport)
	authed.Get("/api/v1/workspaces/{slug}/situation-reports/{id}", a.situationReportStatus)
	authed.Get("/api/v1/workspaces/{slug}/situation-reports/{id}/file", a.situationReportFile)
	authed.Get("/api/v1/workspaces/{slug}/layer-imports/{version}/preview", a.layerPreview)
	authed.Get("/api/v1/workspaces/{slug}/layer-imports/{version}/map", a.layerPreviewMap)
	authed.Post("/api/v1/workspaces/{slug}/layer-imports/{version}/publish", a.layerPublish)
	authed.Put("/api/v1/workspaces/{slug}/layer-imports/{version}/overlay", a.markLayerOverlay)
	authed.Get("/api/v1/workspaces/{slug}/exports", a.listExports)
	authed.Post("/api/v1/workspaces/{slug}/exports", a.createExport)
	authed.Get("/api/v1/workspaces/{slug}/exports/{id}", a.exportStatus)
	authed.Get("/api/v1/workspaces/{slug}/exports/{id}/file", a.exportFile)
	authed.Get("/api/v1/workspaces/{slug}/people", a.people)
	authed.Post("/api/v1/workspaces/{slug}/people", a.addOnePerson)
	authed.Post("/api/v1/workspaces/{slug}/people/check", a.peopleCheck)
	authed.Post("/api/v1/workspaces/{slug}/people/batch", a.peopleBatch)
	authed.Get("/api/v1/workspaces/{slug}/people/template/{format}", a.peopleTemplate)
	authed.Put("/api/v1/workspaces/{slug}/people/{id}", a.changePerson)
	authed.Post("/api/v1/workspaces/{slug}/people/{id}/{action}", a.personAction)
	authed.Get("/api/v1/devices", a.devices)
	authed.Put("/api/v1/devices/{id}", a.devices)
	authed.Delete("/api/v1/devices/{id}", a.devices)
	authed.Post("/api/v1/devices/{id}/wipe", a.wipeDevice)
	// A wiped phone reports that it deleted its data, so this call skips the gate.
	router.With(auth.require).Post("/api/v1/devices/{id}/wiped", a.deviceWiped)
	authed.Get("/api/v1/workspaces/{slug}/devices", a.workspaceDevices)
	authed.Post("/api/v1/workspaces/{slug}/devices/{id}/wipe", a.wipeDevice)
	authed.Get("/api/v1/access-keys", a.accessKeys)
	authed.Post("/api/v1/access-keys", a.accessKeys)
	authed.Delete("/api/v1/access-keys/{id}", a.accessKeys)
	signedIn.Route("/api/v1/workspaces/{slug}/national", func(portal chi.Router) {
		portal.Get("/", a.nationalPortal)
		portal.Get("/incidents", a.nationalIncidents)
		portal.Get("/{view}", a.nationalDashboard)
		portal.Post("/upload", a.nationalReceive)
		portal.Post("/push", a.nationalReceive)
		portal.Put("/states/{state}/sharing", a.nationalSharing)
		portal.Put("/states/{state}/publication", a.nationalPublication)
		portal.Put("/states/{state}/satellite", a.nationalSatellite)
		portal.Put("/states/{state}/feedback", a.nationalFeedback)
		portal.Put("/states/{state}/incidents/{incident}", a.nationalIncidentPut)
	})
	authed.Post("/api/v1/workspaces/{slug}/state-extracts/{id}/{kind}/push", a.nationalLocalPush)
	// The GIS link is the only place a personal access key is accepted.
	router.Route("/ogc/workspaces/{slug}", func(gis chi.Router) {
		gis.Use(a.requireGIS(auth), a.stateWorkspaceOnly)
		gis.Get("/", a.ogcLanding)
		gis.Get("/conformance", a.ogcConformance)
		gis.Get("/api", a.ogcAPI)
		gis.Get("/collections", a.ogcCollections)
		gis.Get("/collections/{collection}", a.ogcCollection)
		gis.Get("/collections/{collection}/items", a.ogcItems)
		gis.Get("/collections/{collection}/items/{feature}", a.ogcItem)
	})
	return router
}

// Limited roles can read their assigned area. Community callers can also
// submit public reports. Keep privileged accounts separate from these roles
// because some write endpoints use the caller's full set of visible records.
func (a api) limitWorkspaceWrites(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := chi.URLParam(r, "slug")
		if slug == "" || r.Method == http.MethodGet || r.Method == http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		caller := r.Context().Value(identityKey{}).(identity)
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		var blocked bool
		err := a.reader.QueryRow(ctx, `
SELECT COALESCE(bool_or(role_slug = 'district_liaison'
    OR (role_slug = 'community_caller' AND NOT $3)), false)
FROM alert_grants WHERE slug = $1 AND oidc_subject = $2`, slug, caller.Subject,
			r.Method == http.MethodPost && r.URL.Path == "/api/v1/workspaces/"+slug+"/fire-intake").Scan(&blocked)
		if err != nil {
			a.logger.Error("Could not check workspace access", "error", err)
			writeError(w, http.StatusInternalServerError, "Could not check workspace access.")
			return
		}
		if blocked {
			writeError(w, http.StatusForbidden, "Your role cannot make this change.")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a api) mountProbes(router chi.Router) {
	router.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	router.Get("/readyz", a.ready)
}

func (a api) ready(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if err := a.pool.Ping(ctx); err != nil {
		writeError(w, http.StatusServiceUnavailable, "The database is unavailable.")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type workspace struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
	Kind string `json:"kind,omitempty"`
}

type unit struct {
	Code      string `json:"code"`
	Name      string `json:"name"`
	LevelSlug string `json:"levelSlug"`
	Path      string `json:"path"`
	// Bounds is the unit's extent as [west, south, east, north] in degrees,
	// or null when the unit has no geometry. The field app fits its map to it.
	Bounds []float64 `json:"bounds"`
}

type roleAssignment struct {
	Workspace workspace `json:"workspace"`
	Hierarchy string    `json:"hierarchy"`
	Role      string    `json:"role"`
	Unit      unit      `json:"unit"`
	BeatCount int64     `json:"beatCount"`
}

type meResponse struct {
	Subject         string           `json:"subject"`
	Username        string           `json:"username"`
	RoleAssignments []roleAssignment `json:"roleAssignments"`
	Setup           meSetup          `json:"setup"`
}

// meSetup says which first-run screens the web app should offer the caller.
type meSetup struct {
	BootstrapAvailable bool     `json:"bootstrapAvailable"`
	Unfinished         []string `json:"unfinished"`
	Claimed            int      `json:"claimedInvitations"`
}

func withAccounts(k *accounts) func(*api) {
	return func(a *api) { a.accounts = k }
}

func withSetup(guard *setupGuard, secrets *settingsCipher, keys *firmsKeys) func(*api) {
	return func(a *api) { a.setup, a.secrets, a.firms = guard, secrets, keys }
}

func (a api) me(w http.ResponseWriter, r *http.Request) {
	caller := r.Context().Value(identityKey{}).(identity)
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	userID, err := a.queries.UpsertUser(ctx, db.UpsertUserParams{
		OidcSubject: caller.Subject,
		Username:    caller.Username,
		DisplayName: caller.Name,
	})
	if err != nil {
		a.logger.Error("Could not save the signed-in user", "error", err)
		writeError(w, http.StatusInternalServerError, "Could not load the signed-in user.")
		return
	}

	if a.emailEnabled {
		if err := saveNotificationEmail(ctx, a.reader, caller); err != nil {
			a.notificationError(w, err)
			return
		}
	}

	var setup meSetup
	setup.Claimed, err = claimInvitations(ctx, a.reader, caller, userID)
	if err == nil {
		setup.Unfinished, err = unfinishedSetups(ctx, a.pool, caller.Subject)
	}
	if err == nil {
		setup.BootstrapAvailable, err = installOpen(ctx, a.pool)
		setup.BootstrapAvailable = setup.BootstrapAvailable && a.setup != nil
	}
	if err != nil {
		a.logger.Error("Could not read first-run setup for the signed-in user", "error", err)
		writeError(w, http.StatusInternalServerError, "Could not load the signed-in user.")
		return
	}

	rows, err := a.queries.ListRoleAssignments(ctx, userID)
	if err != nil {
		a.logger.Error("Could not read the user's role assignments", "error", err)
		writeError(w, http.StatusInternalServerError, "Could not load the signed-in user.")
		return
	}

	assignments := make([]roleAssignment, 0, len(rows))
	publicWorkspaces := make(map[string]bool)
	for _, row := range rows {
		space := workspace{Slug: row.WorkspaceSlug, Name: row.WorkspaceName, Kind: row.WorkspaceKind}
		if row.RoleSlug == "national_public" {
			if !publicWorkspaces[space.Slug] {
				assignments = append(assignments, roleAssignment{Workspace: space, Role: row.RoleSlug})
				publicWorkspaces[space.Slug] = true
			}
			continue
		}
		assignments = append(assignments, roleAssignment{
			Workspace: space,
			Hierarchy: row.HierarchySlug,
			Role:      row.RoleSlug,
			Unit: unit{Code: row.UnitCode, Name: row.UnitName, LevelSlug: row.LevelSlug, Path: row.UnitPath,
				Bounds: row.Bounds},
			BeatCount: row.BeatCount,
		})
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, meResponse{
		Subject: caller.Subject, Username: caller.Username, RoleAssignments: assignments, Setup: setup,
	})
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
