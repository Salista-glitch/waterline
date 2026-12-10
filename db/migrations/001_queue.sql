CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours')
);

CREATE INDEX workspaces_by_expiry ON workspaces (expires_at);

CREATE TABLE alerts (
  workspace_id uuid REFERENCES workspaces (id) ON DELETE CASCADE,
  event_id uuid,
  zone text NOT NULL CHECK (zone IN ('westbank', 'cedar-ridge', 'brookfield')),
  kind text NOT NULL CHECK (kind IN ('outage', 'restored')),
  mode text NOT NULL CHECK (mode IN ('success', 'fail-once', 'always-fail')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, event_id)
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  event_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'retry', 'delivered', 'failed')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, event_id) REFERENCES alerts (workspace_id, event_id) ON DELETE CASCADE,
  UNIQUE (workspace_id, event_id),
  CHECK ((status = 'processing') = (lease_token IS NOT NULL)),
  CHECK ((status = 'processing') = (lease_until IS NOT NULL)),
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL))
);

CREATE INDEX jobs_due ON jobs (available_at, id) WHERE status IN ('queued', 'retry');
CREATE INDEX jobs_leased ON jobs (lease_until) WHERE status = 'processing';
CREATE INDEX jobs_by_workspace ON jobs (workspace_id, created_at DESC, id);

CREATE TABLE job_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('queued', 'claimed', 'lease_reclaimed', 'retry_scheduled', 'delivered', 'failed', 'lease_exhausted')),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 0 AND 3),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX job_history_by_job ON job_history (job_id, id);

CREATE TABLE delivery_receipts (
  job_id uuid PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
  accepted_at timestamptz NOT NULL DEFAULT now()
);
