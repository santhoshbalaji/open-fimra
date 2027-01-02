package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
)

const (
	agencyProfile = "agency"
	publicProfile = "public"
)

type config struct {
	profile     string
	publishDir  string
	databaseURL string
	issuer      string
	// discoveryURL is where the API reads the provider's keys. It defaults to
	// the issuer and can be a local address when the issuer is a public one.
	discoveryURL string
	extraIssuers []string
	audience     string
	httpAddr     string
	firmsMapKey  string
	corsOrigins  string
	uploadDir    string
	exportDir    string
	exportTTL    time.Duration
	setupCode    string
}

func loadConfig() config {
	profile := envOr("FIMRA_PROFILE", agencyProfile)
	if profile == publicProfile {
		return config{
			profile:     profile,
			databaseURL: strings.TrimSpace(os.Getenv("FIMRA_DATABASE_URL")),
			publishDir:  strings.TrimSpace(os.Getenv("FIMRA_PUBLISH_DIR")),
			httpAddr:    envOr("FIMRA_HTTP_ADDR", "127.0.0.1:18090"),
			firmsMapKey: strings.TrimSpace(os.Getenv("FIMRA_FIRMS_MAP_KEY")),
			corsOrigins: envOr("FIMRA_PUBLIC_CORS_ORIGINS", envOr("FIMRA_PUBLISH_ORIGINS", "*")),
		}
	}
	issuer := envOr("FIMRA_OIDC_ISSUER", "http://127.0.0.1:18180/realms/open-fimra")
	return config{
		profile:      profile,
		databaseURL:  envOr("FIMRA_DATABASE_URL", "postgres://fimra:fimra-dev@127.0.0.1:15432/fimra?sslmode=disable"),
		issuer:       issuer,
		discoveryURL: envOr("FIMRA_OIDC_DISCOVERY_URL", issuer),
		extraIssuers: strings.Split(os.Getenv("FIMRA_OIDC_EXTRA_ISSUERS"), ","),
		audience:     envOr("FIMRA_OIDC_AUDIENCE", "open-fimra-api"),
		httpAddr:     envOr("FIMRA_HTTP_ADDR", "127.0.0.1:18090"),
		firmsMapKey:  strings.TrimSpace(os.Getenv("FIMRA_FIRMS_MAP_KEY")),
		corsOrigins:  envOr("FIMRA_CORS_ORIGINS", devOrigins),
		uploadDir:    envOr("FIMRA_UPLOAD_DIR", ".geo-uploads"),
		exportDir:    envOr("FIMRA_EXPORT_DIR", ".geo-exports"),
		exportTTL:    defaultExportTTL,
		setupCode:    strings.TrimSpace(os.Getenv("FIMRA_SETUP_CODE")),
	}
}

// openSetup prepares the one-time setup code while the install has no
// workspaces. It returns nil once the install is set up.
func openSetup(ctx context.Context, pool *pgxpool.Pool, code string, logger *slog.Logger) (*setupGuard, error) {
	open, err := installOpen(ctx, pool)
	if err != nil {
		return nil, fmt.Errorf("could not check first-run setup: %w", err)
	}
	if !open {
		return nil, nil
	}
	if code != "" {
		if len(normalSetupCode(code)) < 12 {
			return nil, fmt.Errorf("FIMRA_SETUP_CODE must have at least 12 letters and digits")
		}
		logger.Warn("First-run setup is open. Sign in to the web app and enter the setup code from FIMRA_SETUP_CODE.")
		return newSetupGuard(code), nil
	}
	code, err = generateSetupCode()
	if err != nil {
		return nil, fmt.Errorf("could not create a setup code: %w", err)
	}
	// Printing this one-time code is deliberate: only someone who can read
	// the server's log can claim the install. It stops working once used.
	logger.Warn("First-run setup is open. Sign in to the web app and enter this one-time setup code.", "setupCode", code)
	return newSetupGuard(code), nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg := loadConfig()
	var err error
	switch cfg.profile {
	case publicProfile, agencyProfile:
	default:
		logger.Error("FIMRA_PROFILE must be agency or public")
		os.Exit(1)
	}
	if raw := os.Getenv("FIMRA_EXPORT_TTL"); cfg.profile == agencyProfile && raw != "" {
		cfg.exportTTL, err = time.ParseDuration(raw)
		if err != nil || cfg.exportTTL < time.Minute {
			logger.Error("FIMRA_EXPORT_TTL must be a duration of at least one minute, such as 24h", "value", raw, "error", err)
			os.Exit(1)
		}
	}
	if len(os.Args) > 1 {
		err = runCommand(ctx, cfg, os.Args[1:])
	} else {
		err = run(ctx, cfg, logger)
	}
	if err != nil {
		logger.Error("Open FIMRA stopped", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, cfg config, logger *slog.Logger) error {
	if cfg.profile == publicProfile {
		if cfg.databaseURL == "" {
			return fmt.Errorf("FIMRA_DATABASE_URL must point to a dedicated public database")
		}
		bounds, err := configuredIngestBounds()
		if err != nil {
			return err
		}
		if bounds == nil {
			return fmt.Errorf("FIMRA_INGEST_BOUNDS is required in the public profile")
		}
	}
	pollSettings, err := readFIRMSPollSettings()
	if err != nil {
		return err
	}
	if !pollSettings.enabled {
		logger.Info("FIRMS polling is off because FIMRA_FIRMS_POLL_ENABLED is false.")
	}
	startup, cancelStartup := context.WithTimeout(ctx, 10*time.Second)
	defer cancelStartup()

	pool, err := openPool(startup, cfg.databaseURL)
	if err != nil {
		if cfg.profile == publicProfile {
			return fmt.Errorf("could not configure the public database connection from FIMRA_DATABASE_URL")
		}
		return fmt.Errorf("could not configure the database connection: %w", err)
	}
	defer pool.Close()
	if err := pool.Ping(startup); err != nil {
		return fmt.Errorf("could not connect to the database: %w", err)
	}

	var handler http.Handler
	var jobs *river.Client[pgx.Tx]
	if cfg.profile == publicProfile {
		if err := checkPublicDatabase(startup, pool); err != nil {
			return err
		}
		var files *os.Root
		if cfg.publishDir != "" {
			files, err = os.OpenRoot(cfg.publishDir)
			if err != nil {
				return fmt.Errorf("could not open FIMRA_PUBLISH_DIR: %w", err)
			}
			defer files.Close()
		}
		handler = newPublicHandler(pool, files, cfg.corsOrigins)
		keys := newFIRMSKeys(pool, nil, cfg.firmsMapKey, nil)
		keys.environmentOnly = true
		keys.pollSettings = pollSettings
		jobs, err = newProfileJobClient(pool, logger, keys, nil, pushSettings{}, publicProfile)
		if err != nil {
			return fmt.Errorf("could not configure the job queue: %w", err)
		}
		if pollSettings.enabled && cfg.firmsMapKey == "" {
			logger.Info("FIRMS polling is off. Set FIMRA_FIRMS_MAP_KEY to enable it.")
		}
	} else {
		handler, jobs, err = agencyRuntime(startup, pool, cfg, logger, pollSettings)
		if err != nil {
			return err
		}
	}

	listener, err := new(net.ListenConfig).Listen(startup, "tcp", cfg.httpAddr)
	if err != nil {
		return fmt.Errorf("could not listen on %s: %w", cfg.httpAddr, err)
	}
	defer listener.Close()

	if err := jobs.Start(ctx); err != nil {
		return fmt.Errorf("could not start the job queue: %w", err)
	}
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := jobs.Stop(shutdown); err != nil {
			logger.Error("Could not stop the job queue before the deadline", "error", err)
		}
	}()

	writeTimeout := 5 * time.Minute
	if cfg.profile == agencyProfile {
		writeTimeout = 15 * time.Second
		go runExportCleanup(ctx, pool, cfg.exportDir, logger)
	}

	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      writeTimeout,
		IdleTimeout:       time.Minute,
	}
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	logger.Info("API listening", "address", listener.Addr().String())

	select {
	case err := <-served:
		return fmt.Errorf("could not serve HTTP requests: %w", err)
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			_ = server.Close()
			return fmt.Errorf("could not shut down HTTP before the deadline: %w", err)
		}
		return nil
	}
}

func agencyRuntime(ctx context.Context, pool *pgxpool.Pool, cfg config, logger *slog.Logger, pollSettings firmsPollSettings) (http.Handler, *river.Client[pgx.Tx], error) {
	choices, err := loadFeedbackChoices(os.Getenv("FIMRA_SOURCE_FEEDBACK_CHOICES"))
	if err != nil {
		return nil, nil, err
	}
	provider, err := discoverProviderAt(ctx, cfg.discoveryURL, cfg.issuer)
	if err != nil {
		return nil, nil, fmt.Errorf("could not discover the OpenID Connect provider at %s: %w", cfg.discoveryURL, err)
	}

	smtp, err := readSMTPConfig()
	if err != nil {
		return nil, nil, err
	}
	var email notificationChannel
	if smtp != nil {
		email = smtp
	}
	push, err := readPushSettings()
	if err != nil {
		return nil, nil, err
	}
	if !push.enabled() {
		logger.Info("Push notifications are off. Set FIMRA_PUSH_SERVERS to the field app's push server to turn them on.")
	}
	secrets, err := readSettingsCipher()
	if err != nil {
		return nil, nil, err
	}
	if secrets == nil {
		logger.Info("Encrypted settings are off because FIMRA_SETTINGS_KEY is empty. FIRMS keys cannot be saved in the wizard.")
	}
	setup, err := openSetup(ctx, pool, cfg.setupCode, logger)
	if err != nil {
		return nil, nil, err
	}
	keys := newFIRMSKeys(pool, secrets, cfg.firmsMapKey, nil)
	keys.pollSettings = pollSettings
	auth := newAuthenticator(provider, cfg.issuer, cfg.audience, cfg.extraIssuers...)
	auth.emailEnabled = email != nil
	jobs, err := newJobClient(pool, logger, keys, email, push)
	if err != nil {
		return nil, nil, fmt.Errorf("could not configure the job queue: %w", err)
	}
	attachments, maxAttachment, err := attachmentStoreFromEnv(os.Getenv)
	if err != nil {
		return nil, nil, err
	}
	people, err := readAccounts(cfg.discoveryURL)
	if err != nil {
		return nil, nil, err
	}
	if people == nil {
		logger.Info("Accounts are managed in the sign-in server. Set FIMRA_ACCOUNTS_CLIENT_ID and its secret to add people in the app.")
	}

	if pollSettings.enabled && cfg.firmsMapKey == "" {
		logger.Info("FIMRA_FIRMS_MAP_KEY is empty, so FIRMS polling requires a key saved in installation settings")
	}

	fireMap, err := readPublicFeed()
	if err != nil {
		return nil, nil, err
	}
	if fireMap == nil {
		logger.Info("Fire data from fimra.cloud is off because FIMRA_PUBLIC_FEED_BASE_URL is off.")
	}

	return newHandler(pool, auth, logger, cfg.corsOrigins, cfg.uploadDir, jobs,
		withExports(cfg.exportDir, cfg.exportTTL), withSetup(setup, secrets, keys), withAttachments(attachments, maxAttachment), withPush(push), withAccounts(people),
		func(a *api) { a.feedbackChoices, a.fireMap = choices, fireMap }), jobs, nil
}
