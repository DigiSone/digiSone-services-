CREATE TABLE IF NOT EXISTS api_rate_limits (
    key_hash TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (key_hash, window_start)
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limits_window
ON api_rate_limits(window_start);
