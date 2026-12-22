async function ensureExternalAccessSyncSchema(pool) {
  await pool.query(`
    ALTER TABLE external_sync_configs
      ADD COLUMN IF NOT EXISTS access_queue_initialized BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS access_finalized_day DATE;

    CREATE TABLE IF NOT EXISTS external_access_sync_queue (
      id BIGSERIAL PRIMARY KEY,
      config_id INTEGER NOT NULL REFERENCES external_sync_configs(id) ON DELETE CASCADE,
      source_kind TEXT NOT NULL CHECK (source_kind IN ('door', 'face')),
      source_id BIGINT NOT NULL,
      event_time TIMESTAMPTZ NOT NULL,
      needs_review BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE (config_id, source_kind, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_external_access_sync_queue_pending
      ON external_access_sync_queue(config_id, event_time, id) WHERE NOT needs_review;
    CREATE INDEX IF NOT EXISTS idx_external_access_sync_queue_review
      ON external_access_sync_queue(config_id, event_time) WHERE needs_review;
    CREATE TABLE IF NOT EXISTS external_access_sync_days (
      config_id INTEGER NOT NULL REFERENCES external_sync_configs(id) ON DELETE CASCADE,
      work_day DATE NOT NULL,
      PRIMARY KEY (config_id, work_day)
    );

    CREATE OR REPLACE FUNCTION ba_queue_external_access_event()
    RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    BEGIN
      INSERT INTO external_access_sync_queue (config_id, source_kind, source_id, event_time)
      SELECT id, TG_ARGV[0], NEW.id, NEW.event_time
      FROM external_sync_configs WHERE event_type = 'access_control' AND archived_at IS NULL
      ON CONFLICT (config_id, source_kind, source_id) DO NOTHING;
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS queue_external_access_door ON isapi_access_events;
    CREATE TRIGGER queue_external_access_door AFTER INSERT ON isapi_access_events
      FOR EACH ROW EXECUTE FUNCTION ba_queue_external_access_event('door');
    DROP TRIGGER IF EXISTS queue_external_access_face ON isapi_face_contrast_events;
    CREATE TRIGGER queue_external_access_face AFTER INSERT ON isapi_face_contrast_events
      FOR EACH ROW EXECUTE FUNCTION ba_queue_external_access_event('face');
  `);
}

module.exports = ensureExternalAccessSyncSchema;
