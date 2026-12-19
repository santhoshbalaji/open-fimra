-- +goose Up
SET LOCAL lock_timeout = '5s';

ALTER TABLE ingest_runs
    ADD COLUMN error_class text CHECK (error_class IN (
        'dns', 'timeout', 'transport', 'http_transient', 'http_status', 'decode', 'database', 'cancelled', 'backoff'
    )),
    DROP CONSTRAINT ingest_runs_status_check,
    DROP CONSTRAINT ingest_runs_check2,
    ADD CONSTRAINT ingest_runs_status_check CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
    ADD CONSTRAINT ingest_runs_error_message_check
        CHECK ((status IN ('failed', 'skipped')) = (error_message IS NOT NULL)),
    ADD CONSTRAINT ingest_runs_error_class_status_check CHECK (
        (status <> 'skipped' OR (kind = 'poll' AND error_class IS NOT DISTINCT FROM 'backoff'))
        AND (error_class IS NULL OR (status = 'failed' AND error_class <> 'backoff')
             OR (status = 'skipped' AND error_class = 'backoff'))
    );

-- +goose Down
SET LOCAL lock_timeout = '5s';

UPDATE ingest_runs SET status = 'failed', error_class = NULL WHERE status = 'skipped';

ALTER TABLE ingest_runs
    DROP CONSTRAINT ingest_runs_status_check,
    DROP CONSTRAINT ingest_runs_error_message_check,
    DROP CONSTRAINT ingest_runs_error_class_status_check,
    DROP COLUMN error_class,
    ADD CONSTRAINT ingest_runs_status_check CHECK (status IN ('running', 'succeeded', 'failed')),
    ADD CONSTRAINT ingest_runs_check2 CHECK ((status = 'failed') = (error_message IS NOT NULL));
