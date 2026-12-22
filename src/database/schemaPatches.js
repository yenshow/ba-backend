/**
 * 既有資料庫 schema 增量修補（啟動時執行；新裝仍由 initSchema 建立完整 enum）。
 */
const logger = require("../utils/logger").createLogger("schemaPatches");
const {
  isValidSensorParameterKey,
} = require("../constants/environmentParameterCatalog");
const {
  syncEnergyAlertRuleCatalog,
  migrateEnergySettingsToAlertRules,
} = require("./syncEnergyAlertRuleCatalog");
const {
  syncSecurityAlertRuleCatalog,
} = require("./syncSecurityAlertRuleCatalog");

/** 與 initSchema `alert_source`、alertService.ALERT_SOURCES 對齊 */
const ALERT_SOURCE_ENUM_VALUES = [
  "device",
  "environment",
  "lighting",
  "people_counting",
  "drainage",
  "power",
  "energy",
  "hvac",
  "air_circulation",
  "fire",
  "emergency_rescue",
  "smoke_alarm",
  "security",
];

const sanitizeEnumName = (name) => String(name || "").replace(/[^a-z_]/gi, "");
const sanitizeEnumValue = (value) => String(value || "").replace(/'/g, "''");

async function ensureEnumValue(pool, enumName, value) {
  const safeEnum = sanitizeEnumName(enumName);
  const safeValue = sanitizeEnumValue(value);
  if (!safeEnum || !safeValue) return;

  await pool.query(`
    DO $do$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_type WHERE typname = '${safeEnum}')
         AND NOT EXISTS (
           SELECT 1
           FROM pg_enum e
           INNER JOIN pg_type t ON e.enumtypid = t.oid
           WHERE t.typname = '${safeEnum}'
             AND e.enumlabel = '${safeValue}'
         ) THEN
        ALTER TYPE ${safeEnum} ADD VALUE '${safeValue}';
      END IF;
    END
    $do$;
  `);
}

async function ensureAlertSourceEnumValues(pool) {
  for (const value of ALERT_SOURCE_ENUM_VALUES) {
    await ensureEnumValue(pool, "alert_source", value);
  }
}

async function createUpdatedAtTrigger(pool, tableName) {
  await pool.query(`
    DROP TRIGGER IF EXISTS update_${tableName}_updated_at ON ${tableName};
    CREATE TRIGGER update_${tableName}_updated_at
      BEFORE UPDATE ON ${tableName} FOR EACH ROW
      EXECUTE FUNCTION update_updated_at_column();
  `);
}

async function ensureExternalIntegrationTables(pool) {
  const EVENT_TYPE_CHECK = `(
    'access_control','energy','operational','vehicle','alerts','environment'
  )`;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS external_sync_configs (
      id SERIAL PRIMARY KEY,
      event_type VARCHAR(32) NOT NULL DEFAULT 'access_control',
      push_mode VARCHAR(16) NOT NULL DEFAULT 'fixed',
      push_time TIME,
      push_interval_seconds INTEGER,
      db_type VARCHAR(16) NOT NULL CHECK (db_type IN ('postgres','sqlserver','mysql')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK (port >= 1 AND port <= 65535),
      database_name TEXT NOT NULL,
      username TEXT NOT NULL,
      password_enc TEXT NOT NULL,
      target_table TEXT NOT NULL,
      cursor_ts TIMESTAMPTZ,
      cursor_event_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // 作用中唯一性 (event_type) 由 archiveSchema partial index 建立
  await pool.query(`
    ALTER TABLE external_sync_configs
      ADD COLUMN IF NOT EXISTS cursor_event_id BIGINT
  `);
  await pool.query(`
    ALTER TABLE external_sync_configs
      ADD COLUMN IF NOT EXISTS options_json JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
  await pool.query(`
    ALTER TABLE external_sync_configs
      ADD COLUMN IF NOT EXISTS push_mode VARCHAR(16) NOT NULL DEFAULT 'fixed'
  `);
  await pool.query(`
    ALTER TABLE external_sync_configs
      ADD COLUMN IF NOT EXISTS push_interval_seconds INTEGER
  `);
  await pool.query(`
    ALTER TABLE external_sync_configs
      ALTER COLUMN push_time DROP NOT NULL
  `);
  await pool.query(`
    ALTER TABLE external_sync_configs ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
    UPDATE external_sync_configs SET archived_at = CURRENT_TIMESTAMP
      WHERE event_type = 'people_counting' AND archived_at IS NULL;
  `);
  await pool.query(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT con.conname AS cname
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE rel.relname = 'external_sync_configs'
          AND con.contype = 'c'
          AND (
            con.conname IN (
              'external_sync_configs_event_type_check',
              'external_sync_configs_push_mode_check',
              'external_sync_configs_push_schedule_check'
            )
            OR pg_get_constraintdef(con.oid) ILIKE '%event_type%'
            OR pg_get_constraintdef(con.oid) ILIKE '%push_mode%'
          )
      LOOP
        EXECUTE format('ALTER TABLE external_sync_configs DROP CONSTRAINT %I', r.cname);
      END LOOP;
      ALTER TABLE external_sync_configs
        ADD CONSTRAINT external_sync_configs_event_type_check
        CHECK (archived_at IS NOT NULL OR event_type IN ${EVENT_TYPE_CHECK});
      ALTER TABLE external_sync_configs
        ADD CONSTRAINT external_sync_configs_push_mode_check
        CHECK (push_mode IN ('fixed','realtime'));
      ALTER TABLE external_sync_configs
        ADD CONSTRAINT external_sync_configs_push_schedule_check
        CHECK (
          (push_mode = 'fixed' AND push_time IS NOT NULL)
          OR (
            push_mode = 'realtime'
            AND push_interval_seconds IS NOT NULL
            AND push_interval_seconds >= 3
            AND push_interval_seconds <= 1800
          )
        );
    END $$;
  `);
  await createUpdatedAtTrigger(pool, "external_sync_configs");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_external_sync_configs_push_time
    ON external_sync_configs(push_time);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS external_sync_field_mappings (
      id SERIAL PRIMARY KEY,
      config_id INTEGER NOT NULL REFERENCES external_sync_configs(id) ON DELETE CASCADE,
      field_key VARCHAR(64) NOT NULL,
      target_column TEXT NOT NULL,
      format TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(config_id, field_key)
    )
  `);
  await createUpdatedAtTrigger(pool, "external_sync_field_mappings");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_external_sync_field_mappings_config
    ON external_sync_field_mappings(config_id);
  `);
  await pool.query(`
    ALTER TABLE external_sync_field_mappings
      ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0
  `);
  await pool.query(`
    UPDATE external_sync_field_mappings m
    SET sort_order = sub.rn
    FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY config_id ORDER BY id ASC) AS rn
      FROM external_sync_field_mappings
      WHERE sort_order = 0
    ) sub
    WHERE m.id = sub.id AND m.sort_order = 0
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_external_sync_field_mappings_config_sort
    ON external_sync_field_mappings(config_id, sort_order);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS external_sync_run_logs (
      id BIGSERIAL PRIMARY KEY,
      config_id INTEGER NOT NULL REFERENCES external_sync_configs(id) ON DELETE CASCADE,
      started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMPTZ,
      success BOOLEAN NOT NULL DEFAULT FALSE,
      row_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    ALTER TABLE external_sync_run_logs ADD COLUMN IF NOT EXISTS pending_delivery JSONB;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_external_sync_one_pending_delivery
    ON external_sync_run_logs(config_id) WHERE pending_delivery IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_external_sync_run_logs_config_time
    ON external_sync_run_logs(config_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_external_sync_run_logs_success
    ON external_sync_run_logs(success, started_at DESC);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS record_export_rules (
      id SERIAL PRIMARY KEY,
      event_type VARCHAR(32) NOT NULL DEFAULT 'access_control',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      name TEXT NOT NULL,
      filename_prefix TEXT NOT NULL,
      date_format TEXT NOT NULL,
      time_format TEXT NOT NULL,
      output_format VARCHAR(8) NOT NULL CHECK (output_format IN ('csv','txt')),
      export_time TIME NOT NULL,
      schedule_freq VARCHAR(16) NOT NULL DEFAULT 'daily',
      schedule_day INTEGER NULL,
      storage_type VARCHAR(8) NOT NULL CHECK (storage_type IN ('local','sftp')),
      local_dir TEXT,
      sftp_host TEXT,
      sftp_port INTEGER CHECK (sftp_port IS NULL OR (sftp_port >= 1 AND sftp_port <= 65535)),
      sftp_username TEXT,
      sftp_password_enc TEXT,
      sftp_remote_dir TEXT,
      filter_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS filter_json JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS schedule_freq VARCHAR(16) NOT NULL DEFAULT 'daily'
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS schedule_day INTEGER NULL
  `);
  await pool.query(`
    DO $$
    BEGIN
      ALTER TABLE record_export_rules
        DROP CONSTRAINT IF EXISTS record_export_rules_schedule_freq_check;
      ALTER TABLE record_export_rules
        ADD CONSTRAINT record_export_rules_schedule_freq_check
        CHECK (schedule_freq IN ('daily','weekly','monthly','interval'));
    END $$;
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS export_interval_seconds INTEGER NULL
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      DROP COLUMN IF EXISTS description
  `);
  await pool.query(`
    ALTER TABLE record_export_rules ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
    UPDATE record_export_rules SET archived_at = CURRENT_TIMESTAMP, enabled = FALSE
      WHERE event_type = 'people_counting' AND archived_at IS NULL;
  `);
  await pool.query(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT con.conname AS cname
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE rel.relname = 'record_export_rules'
          AND con.contype = 'c'
          AND (
            con.conname = 'record_export_rules_event_type_check'
            OR pg_get_constraintdef(con.oid) ILIKE '%event_type%'
          )
      LOOP
        EXECUTE format('ALTER TABLE record_export_rules DROP CONSTRAINT %I', r.cname);
      END LOOP;
      ALTER TABLE record_export_rules
        ADD CONSTRAINT record_export_rules_event_type_check
        CHECK (archived_at IS NOT NULL OR event_type IN ${EVENT_TYPE_CHECK});
    END $$;
  `);
  await createUpdatedAtTrigger(pool, "record_export_rules");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_record_export_rules_event_enabled
    ON record_export_rules(event_type, enabled);
    CREATE INDEX IF NOT EXISTS idx_record_export_rules_export_time
    ON record_export_rules(export_time);
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS column_delimiter TEXT NOT NULL DEFAULT ','
  `);
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS include_header BOOLEAN NOT NULL DEFAULT TRUE
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS record_export_rule_groups (
      id SERIAL PRIMARY KEY,
      rule_id INTEGER NOT NULL REFERENCES record_export_rules(id) ON DELETE CASCADE,
      group_id INTEGER NOT NULL REFERENCES person_groups(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(rule_id, group_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_record_export_rule_groups_rule
    ON record_export_rule_groups(rule_id);
    CREATE INDEX IF NOT EXISTS idx_record_export_rule_groups_group
    ON record_export_rule_groups(group_id);
  `);

  // 遷移既有門禁規則群組 → filter_json.groupIds（須在 rule_groups 表建立後）
  await pool.query(`
    UPDATE record_export_rules r
    SET filter_json = jsonb_build_object(
      'groupIds',
      COALESCE((
        SELECT jsonb_agg(g.group_id ORDER BY g.group_id)
        FROM record_export_rule_groups g
        WHERE g.rule_id = r.id
      ), '[]'::jsonb)
    )
    WHERE r.event_type = 'access_control'
      AND (
        r.filter_json IS NULL
        OR r.filter_json = '{}'::jsonb
        OR NOT (r.filter_json ? 'groupIds')
      )
      AND EXISTS (
        SELECT 1 FROM record_export_rule_groups g WHERE g.rule_id = r.id
      )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS record_export_field_mappings (
      id SERIAL PRIMARY KEY,
      rule_id INTEGER NOT NULL REFERENCES record_export_rules(id) ON DELETE CASCADE,
      field_key VARCHAR(64) NOT NULL,
      header_label TEXT,
      format TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(rule_id, field_key)
    )
  `);
  await createUpdatedAtTrigger(pool, "record_export_field_mappings");
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_record_export_field_mappings_rule
    ON record_export_field_mappings(rule_id, sort_order);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS record_export_run_logs (
      id BIGSERIAL PRIMARY KEY,
      rule_id INTEGER NOT NULL REFERENCES record_export_rules(id) ON DELETE CASCADE,
      started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMPTZ,
      success BOOLEAN NOT NULL DEFAULT FALSE,
      row_count INTEGER NOT NULL DEFAULT 0,
      file_paths TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      error_message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_record_export_run_logs_rule_time
    ON record_export_run_logs(rule_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_record_export_run_logs_success
    ON record_export_run_logs(success, started_at DESC);
  `);
  await ensureRecordExportRunTracking(pool);
}

async function ensureRecordExportRunTracking(pool) {
  await pool.query(`
    ALTER TABLE record_export_rules
      ADD COLUMN IF NOT EXISTS interval_started_at TIMESTAMPTZ;
    ALTER TABLE record_export_run_logs
      ADD COLUMN IF NOT EXISTS run_kind TEXT CHECK (run_kind IN ('interval', 'fixed', 'backfill')),
      ADD COLUMN IF NOT EXISTS window_start TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS window_end TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS output_path TEXT,
      ADD COLUMN IF NOT EXISTS staged_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_record_export_run_logs_output_path
      ON record_export_run_logs(output_path) WHERE output_path IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_record_export_run_logs_interval_end
      ON record_export_run_logs(rule_id, window_end DESC) WHERE run_kind = 'interval' AND success;
  `);
}

async function ensureOperationalEventsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS operational_events (
      id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      source VARCHAR(64) NOT NULL,
      event_kind VARCHAR(32) NOT NULL
        CHECK (event_kind IN (
          'control_write', 'state_change',
          'access', 'vehicle', 'elevator', 'intercom'
        )),
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      system_id INTEGER REFERENCES location_systems(id) ON DELETE SET NULL,
      device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
      bit_key VARCHAR(64),
      address INTEGER,
      old_value BOOLEAN,
      new_value BOOLEAN,
      message TEXT NOT NULL,
      actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ref_table VARCHAR(64),
      ref_id BIGINT,
      payload JSONB
    )
  `);

  // 既有庫：移除 linkage_write／alert_id 相容殘留
  await pool.query(`
    DO $do$
    DECLARE
      r RECORD;
    BEGIN
      IF to_regclass('public.operational_events') IS NULL THEN
        RETURN;
      END IF;

      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'operational_events'
          AND column_name = 'alert_id'
      ) THEN
        EXECUTE 'DROP INDEX IF EXISTS idx_operational_events_alert_id';
        EXECUTE 'ALTER TABLE operational_events DROP COLUMN alert_id';
      END IF;

      UPDATE operational_events
      SET event_kind = 'control_write'
      WHERE event_kind = 'linkage_write';

      FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'operational_events'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%event_kind%'
      LOOP
        EXECUTE format(
          'ALTER TABLE operational_events DROP CONSTRAINT %I',
          r.conname
        );
      END LOOP;

      ALTER TABLE operational_events
        ADD CONSTRAINT operational_events_event_kind_check
        CHECK (event_kind IN (
          'control_write', 'state_change',
          'access', 'vehicle', 'elevator', 'intercom'
        ));
    END
    $do$;
  `);

  // 既有庫：occurred_at → created_at（刪原寫入時間欄）；summary → message
  await pool.query(`
    DO $do$
    BEGIN
      IF to_regclass('public.operational_events') IS NULL THEN
        RETURN;
      END IF;

      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'operational_events'
          AND column_name = 'occurred_at'
      ) THEN
        DROP INDEX IF EXISTS idx_operational_events_occurred;
        DROP INDEX IF EXISTS idx_operational_events_source_occurred;
        DROP INDEX IF EXISTS idx_operational_events_kind_occurred;
        ALTER TABLE operational_events DROP COLUMN IF EXISTS created_at;
        ALTER TABLE operational_events RENAME COLUMN occurred_at TO created_at;
      END IF;

      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'operational_events'
          AND column_name = 'summary'
      ) THEN
        ALTER TABLE operational_events RENAME COLUMN summary TO message;
      END IF;
    END
    $do$;
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_operational_events_created
      ON operational_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_events_source_created
      ON operational_events(source, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_events_kind_created
      ON operational_events(event_kind, created_at DESC);
  `);
}

async function migrateLegacySensorModelConfigs(pool) {
  const { rows } = await pool.query(`
    SELECT id, name, config
    FROM device_models
    WHERE type_code = 'sensor'
      AND config ? 'modbusPoints'
    ORDER BY id
  `);

  let migratedCount = 0;
  for (const row of rows) {
    const config =
      row.config && typeof row.config === "object" ? row.config : {};
    const legacyPoints = Array.isArray(config.modbusPoints)
      ? config.modbusPoints
      : [];
    let sensorParameters = config.sensorParameters;
    let registerType = config.registerType;

    if (!Array.isArray(sensorParameters)) {
      const convertedParameters = [];
      const registerTypes = new Set();

      for (const point of legacyPoints) {
        const type = String(point?.key || point?.type || "").trim();
        const address = Number(point?.address);
        const pointRegisterType = String(
          point?.registerType || point?.register_type || "holding",
        ).toLowerCase();

        if (
          !isValidSensorParameterKey(type) ||
          !Number.isInteger(address) ||
          address < 0
        ) {
          continue;
        }
        if (
          ["coils", "discrete", "holding", "input"].includes(pointRegisterType)
        ) {
          registerTypes.add(pointRegisterType);
        }

        const transform = String(point?.transform || "").trim();
        convertedParameters.push({
          type,
          modbusConfig: {
            address,
            ...(transform ? { transform } : {}),
          },
        });
      }

      if (registerTypes.size > 1) {
        logger.error("感測器舊型號混用多種 registerType，無法自動遷移", {
          module: "schemaPatches",
          modelId: row.id,
          modelName: row.name,
          registerTypes: [...registerTypes],
        });
        continue;
      }

      sensorParameters = convertedParameters;
      registerType = [...registerTypes][0] || "holding";
    }

    const nextConfig = {
      ...config,
      registerType: registerType || "holding",
      sensorParameters,
    };
    delete nextConfig.modbusPoints;
    await pool.query(
      "UPDATE device_models SET config = $1::jsonb WHERE id = $2",
      [JSON.stringify(nextConfig), row.id],
    );
    migratedCount += 1;
  }

  return migratedCount;
}

async function ensureEnergyTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS energy_readings (
      id BIGSERIAL PRIMARY KEY,
      device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      recorded_at TIMESTAMP NOT NULL,
      data JSONB NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_energy_readings_device_recorded
      ON energy_readings(device_id, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_energy_readings_recorded_at
      ON energy_readings(recorded_at);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS energy_usage_aggregated (
      id BIGSERIAL PRIMARY KEY,
      device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      bucket_type VARCHAR(10) NOT NULL,
      bucket_at TIMESTAMP NOT NULL,
      delta_energy_kwh DOUBLE PRECISION,
      delta_water_m3 DOUBLE PRECISION,
      tou_peak_kwh DOUBLE PRECISION,
      tou_semi_peak_kwh DOUBLE PRECISION,
      tou_off_peak_kwh DOUBLE PRECISION,
      max_power_kw DOUBLE PRECISION,
      max_demand_kw DOUBLE PRECISION,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(device_id, bucket_type, bucket_at)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_energy_agg_device_bucket
      ON energy_usage_aggregated(device_id, bucket_type, bucket_at);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS energy_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await createUpdatedAtTrigger(pool, "energy_settings");
  await pool.query(`
    INSERT INTO energy_settings (id, config)
    VALUES (1, '{}'::jsonb)
    ON CONFLICT (id) DO NOTHING
  `);
}

/** 既有庫：曾用 type_code=nvr 者遷移為 camera＋category/is_nvr，再收斂 CHECK */
async function migrateLegacyNvrTypeCodeToCamera(pool) {
  if (!pool) return;
  await pool.query(`
    DO $do$
    BEGIN
      IF to_regclass('public.device_models') IS NOT NULL THEN
        UPDATE device_models
        SET type_code = 'camera',
            category_code = COALESCE(NULLIF(TRIM(category_code), ''), 'nvr')
        WHERE type_code = 'nvr';
      END IF;
      IF to_regclass('public.devices') IS NOT NULL THEN
        UPDATE devices
        SET type_code = 'camera',
            config = COALESCE(config, '{}'::jsonb) || '{"is_nvr": true}'::jsonb
        WHERE type_code = 'nvr';
      END IF;
    END
    $do$;
  `);
}

/** 既有庫：設備／型號 type_code CHECK 對齊固定清單（含 video_intercom） */
async function ensureVideoIntercomTypeCode(pool) {
  await migrateLegacyNvrTypeCodeToCamera(pool);
  await pool.query(`
    DO $do$
    DECLARE
      r RECORD;
    BEGIN
      FOR r IN
        SELECT c.conname, t.relname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname IN ('devices', 'device_models')
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%type_code%'
      LOOP
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.relname, r.conname);
      END LOOP;

      IF to_regclass('public.devices') IS NOT NULL THEN
        ALTER TABLE devices
          ADD CONSTRAINT ck_devices_type_code
          CHECK (type_code IN ('camera','sensor','controller','access_control','video_intercom'));
      END IF;
      IF to_regclass('public.device_models') IS NOT NULL THEN
        ALTER TABLE device_models
          ADD CONSTRAINT ck_device_models_type_code
          CHECK (type_code IN ('camera','sensor','controller','access_control','video_intercom'));
      END IF;
    END
    $do$;
  `);
}

/** 既有庫：access_security → intercom；擴 CHECK；營運事件 source 遷移 */
async function ensureIntercomLocationSystemType(pool) {
  await pool.query(`
    DO $do$
    DECLARE
      r RECORD;
    BEGIN
      IF to_regclass('public.location_systems') IS NULL THEN
        RETURN;
      END IF;
      FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'location_systems'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%system_type%'
      LOOP
        EXECUTE format('ALTER TABLE location_systems DROP CONSTRAINT %I', r.conname);
      END LOOP;
      -- 暫時允許舊＋新鍵以便 UPDATE
      ALTER TABLE location_systems
        ADD CONSTRAINT location_systems_system_type_check
        CHECK (system_type IN (
          'environment', 'lighting', 'hvac', 'air_circulation',
          'people_counting', 'roll_call', 'vehicle_access', 'drainage', 'power',
          'fire', 'emergency_rescue', 'smoke_alarm', 'elevator',
          'access_security', 'intercom', 'security'
        ));
      UPDATE location_systems
        SET system_type = 'intercom'
        WHERE system_type = 'access_security';
      ALTER TABLE location_systems DROP CONSTRAINT location_systems_system_type_check;
      ALTER TABLE location_systems
        ADD CONSTRAINT location_systems_system_type_check
        CHECK (system_type IN (
          'environment', 'lighting', 'hvac', 'air_circulation',
          'people_counting', 'roll_call', 'vehicle_access', 'drainage', 'power',
          'fire', 'emergency_rescue', 'smoke_alarm', 'elevator',
          'intercom', 'security'
        ));
    END
    $do$;
  `);

  if (
    (
      await pool.query(`SELECT to_regclass('public.operational_events') IS NOT NULL AS ok`)
    ).rows[0]?.ok
  ) {
    await pool.query(`
      UPDATE operational_events
      SET source = 'intercom_talk'
      WHERE source = 'access_security_talk'
    `);
    await pool.query(`
      UPDATE operational_events
      SET source = 'intercom_ring'
      WHERE source = 'access_security_ring'
    `);
  }
}

/** 既有庫：警報連動復歸工作佇列 */
async function ensureAlertActionJobsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alert_action_jobs (
      id BIGSERIAL PRIMARY KEY,
      alert_event_id BIGINT NOT NULL REFERENCES alert_events(id) ON DELETE CASCADE,
      rule_id INTEGER,
      action VARCHAR(20) NOT NULL CHECK (action IN (
        'do', 'access_door', 'sip_ring', 'elevator_call', 'email', 'resolve_do', 'rollover_do'
      )),
      due_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      attempts INTEGER NOT NULL DEFAULT 0,
      finished_at TIMESTAMPTZ,
      last_error TEXT,
      UNIQUE (alert_event_id, action)
    );
    CREATE INDEX IF NOT EXISTS idx_alert_action_jobs_pending
      ON alert_action_jobs(due_at, id) WHERE finished_at IS NULL;
  `);
}

async function ensureAlertLinkageJobsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alert_linkage_jobs (
      id BIGSERIAL PRIMARY KEY,
      trigger_execution_id BIGINT NOT NULL REFERENCES alert_linkage_executions(id) ON DELETE CASCADE,
      alert_id INTEGER REFERENCES alerts(id) ON DELETE SET NULL,
      linkage_id INTEGER NOT NULL REFERENCES alert_linkages(id) ON DELETE CASCADE,
      do_device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
      do_address INTEGER,
      asserted_value BOOLEAN NOT NULL,
      revert_value BOOLEAN NOT NULL,
      due_at TIMESTAMPTZ NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'succeeded', 'superseded', 'failed')),
      reason VARCHAR(30) NOT NULL
        CHECK (reason IN ('auto_off', 'resolve', 'rollover')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_alert_linkage_jobs_due
      ON alert_linkage_jobs(status, due_at);
    CREATE INDEX IF NOT EXISTS idx_alert_linkage_jobs_do
      ON alert_linkage_jobs(do_device_id, do_address, due_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_linkage_jobs_trigger_open
      ON alert_linkage_jobs(trigger_execution_id)
      WHERE status IN ('pending', 'failed');
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'alert_linkage_jobs'
          AND column_name = 'due_at' AND data_type = 'timestamp without time zone'
      ) THEN
        ALTER TABLE alert_linkage_jobs ALTER COLUMN due_at TYPE TIMESTAMPTZ
          USING due_at AT TIME ZONE 'UTC';
      END IF;
    END $$;
  `);
}

/** 既有庫：警報電梯呼梯連動表（location_ids 空＝全部電梯地點） */
async function ensureAlertElevatorCallLinkagesTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alert_elevator_call_linkages (
      id SERIAL PRIMARY KEY,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      rule_id INTEGER NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
      location_ids INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(rule_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_alert_elevator_call_linkages_enabled ON alert_elevator_call_linkages(enabled);
    CREATE INDEX IF NOT EXISTS idx_alert_elevator_call_linkages_rule_id ON alert_elevator_call_linkages(rule_id);
  `);
}

/** 既有庫：警報 SIP 室內振鈴連動表 */
async function ensureAlertSipRingLinkagesTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alert_sip_ring_linkages (
      id SERIAL PRIMARY KEY,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      rule_id INTEGER NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
      device_ids INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(rule_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_alert_sip_ring_linkages_enabled ON alert_sip_ring_linkages(enabled);
    CREATE INDEX IF NOT EXISTS idx_alert_sip_ring_linkages_rule_id ON alert_sip_ring_linkages(rule_id);
  `);
}

/** 既有庫：警報門禁連動補 device_ids（空陣列＝全部門禁） */
async function ensureAlertAccessDoorDeviceIds(pool) {
  await pool.query(`
    DO $do$
    BEGIN
      IF to_regclass('public.alert_access_door_linkages') IS NULL THEN
        RETURN;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'alert_access_door_linkages'
          AND column_name = 'device_ids'
      ) THEN
        ALTER TABLE alert_access_door_linkages
          ADD COLUMN device_ids INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
      END IF;
    END
    $do$;
  `);
}

/** 既有庫：攝影機連動補 NVR 通道 trackId（與 camera_device_ids 同序；0＝非 NVR） */
async function ensureAlertCameraLinkageNvrTrackIds(pool) {
  await pool.query(`
    ALTER TABLE alert_camera_linkages
      ADD COLUMN IF NOT EXISTS nvr_track_ids INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[]
  `);
}

/**
 * 既有庫：補 alert_rules 訊息模板鍵欄位（initSchema 已有；舊庫靠 patch）。
 * 必須在 syncEnergyAlertRuleCatalog / migrateEnergySettingsToAlertRules 之前執行。
 */
async function ensureAlertRulesMessageTemplateColumns(pool) {
  await pool.query(`
    ALTER TABLE alert_rules
      ADD COLUMN IF NOT EXISTS message_template_key VARCHAR(120)
  `);
  await pool.query(`
    ALTER TABLE alert_rules
      ADD COLUMN IF NOT EXISTS message_template_custom BOOLEAN DEFAULT FALSE
  `);
}

/**
 * 既有庫：門禁事件補 device_id（身份鍵）
 * 以 operational_events.ref_id 回填（寫入時已有 device_id）。
 */
async function ensureIsapiAccessEventsDeviceId(pool) {
  await pool.query(`
    ALTER TABLE isapi_access_events
      ADD COLUMN IF NOT EXISTS device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_isapi_access_events_device_time
    ON isapi_access_events(device_id, event_time DESC)
  `);

  const fromOe = await pool.query(`
    UPDATE isapi_access_events iae
    SET device_id = oe.device_id
    FROM operational_events oe
    WHERE oe.ref_table = 'isapi_access_events'
      AND oe.ref_id = iae.id
      AND oe.device_id IS NOT NULL
      AND iae.device_id IS NULL
  `);

  const remaining = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM isapi_access_events WHERE device_id IS NULL`,
  );

  logger.info("isapi_access_events.device_id 已確保並回填", {
    module: "schemaPatches",
    backfillFromOperationalEvents: fromOe.rowCount ?? 0,
    remainingNullDeviceId: Number(remaining?.rows?.[0]?.cnt) || 0,
  });
}

/** 既有庫：火災檢測 TMA 事件（雙圖路徑；新裝 SSOT＝initSchema） */
async function ensureIsapiThermalAlarmEventsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS isapi_thermal_alarm_events (
      id BIGSERIAL PRIMARY KEY,
      device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      location_system_id INTEGER,
      event_time TIMESTAMPTZ NOT NULL,
      event_state VARCHAR(32) NOT NULL,
      channel_id INTEGER,
      channel_name VARCHAR(255),
      region_id INTEGER,
      curr_temperature DOUBLE PRECISION,
      rule_temperature DOUBLE PRECISION,
      rule_type VARCHAR(128),
      picture_thermal_path TEXT,
      picture_visible_path TEXT,
      alert_id INTEGER,
      payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_isapi_thermal_alarm_events_device_time
    ON isapi_thermal_alarm_events(device_id, event_time DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_isapi_thermal_alarm_events_alert
    ON isapi_thermal_alarm_events(alert_id)
  `);
}

async function ensureIsapiFaceContrastEventsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS isapi_face_contrast_events (
      id BIGSERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      device_ip VARCHAR(255),
      channel_id INTEGER NOT NULL DEFAULT 1,
      event_time TIMESTAMPTZ NOT NULL,
      event_type VARCHAR(64) NOT NULL DEFAULT 'alarmResult',
      similarity DOUBLE PRECISION,
      employee_no VARCHAR(64),
      person_name VARCHAR(255),
      pid VARCHAR(64),
      certificate_number VARCHAR(128),
      matched BOOLEAN NOT NULL DEFAULT TRUE,
      payload JSONB,
      picture_path TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_isapi_face_contrast_events_location_time
    ON isapi_face_contrast_events(location_id, event_time DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_isapi_face_contrast_events_device_time
    ON isapi_face_contrast_events(device_id, event_time DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_isapi_face_contrast_events_employee
    ON isapi_face_contrast_events(employee_no)
  `);
  await pool.query(`
    ALTER TABLE isapi_face_contrast_events
      ADD COLUMN IF NOT EXISTS picture_path TEXT
  `);
}

async function ensurePdaScanEventsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pda_scan_events (
      id BIGSERIAL PRIMARY KEY,
      device_code VARCHAR(64) NOT NULL,
      barcode TEXT NOT NULL,
      scanned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    ALTER TABLE pda_scan_events
      DROP COLUMN IF EXISTS raw_data,
      DROP COLUMN IF EXISTS code_type,
      DROP COLUMN IF EXISTS code_type_name
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_pda_scan_events_scanned_at
    ON pda_scan_events(scanned_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_pda_scan_events_device
    ON pda_scan_events(device_code, scanned_at DESC)
  `);
}

async function ensureGarmentTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS garment_master (
      barcode VARCHAR(64) PRIMARY KEY,
      employee_name VARCHAR(128),
      department VARCHAR(128),
      plant_code VARCHAR(8),
      garment_type VARCHAR(16),
      wash_count INTEGER NOT NULL DEFAULT 0,
      last_wash_date DATE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pda_entrance_bindings (
      device_code VARCHAR(64) PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      entrance_label VARCHAR(128),
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_pda_entrance_bindings_location
    ON pda_entrance_bindings(location_id)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS garment_wash_limits (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      plant_code VARCHAR(8) NOT NULL,
      garment_type VARCHAR(16) NOT NULL,
      wash_limit INTEGER NOT NULL,
      UNIQUE (location_id, plant_code, garment_type)
    )
  `);
}

/** resolved 列不應殘留 ignored_*（與日界線／updateAlertStatus 語意對齊） */
async function clearResolvedAlertIgnoredFields(pool) {
  const result = await pool.query(`
    UPDATE alerts
    SET ignored_at = NULL,
        ignored_by = NULL
    WHERE status = 'resolved'::alert_status
      AND (ignored_at IS NOT NULL OR ignored_by IS NOT NULL)
  `);
  return { cleared: result.rowCount || 0 };
}

/** 產品：單一地點可多條時段規則。清掉任何「僅 location_id」的 unique（含舊名／PG 預設名） */
async function dropRollCallRulesLocationUnique(pool) {
  await pool.query(`
    DO $$
    DECLARE
      r RECORD;
    BEGIN
      FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON c.conrelid = t.oid
        WHERE t.relname = 'roll_call_rules'
          AND c.contype = 'u'
          AND (
            c.conname IN (
              'uq_roll_call_rules_location',
              'roll_call_rules_location_id_key'
            )
            OR (
              array_length(c.conkey, 1) = 1
              AND EXISTS (
                SELECT 1
                FROM pg_attribute a
                WHERE a.attrelid = c.conrelid
                  AND a.attnum = c.conkey[1]
                  AND a.attname = 'location_id'
              )
            )
          )
      LOOP
        EXECUTE format('ALTER TABLE roll_call_rules DROP CONSTRAINT IF EXISTS %I', r.conname);
      END LOOP;

      FOR r IN
        SELECT i.relname AS index_name
        FROM pg_index x
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_class t ON t.oid = x.indrelid
        WHERE t.relname = 'roll_call_rules'
          AND x.indisunique
          AND NOT x.indisprimary
          AND (
            i.relname IN (
              'uq_roll_call_rules_location',
              'roll_call_rules_location_id_key'
            )
            OR (
              (
                SELECT COUNT(*) FROM unnest(x.indkey) AS k(attnum)
              ) = 1
              AND EXISTS (
                SELECT 1
                FROM pg_attribute a
                WHERE a.attrelid = t.oid
                  AND a.attnum = x.indkey[0]
                  AND a.attname = 'location_id'
              )
            )
          )
      LOOP
        EXECUTE format('DROP INDEX IF EXISTS %I', r.index_name);
      END LOOP;
    END $$
  `);
}

async function ensureRollCallTables(pool) {
  const runPatchStep = async (label, fn) => {
    try {
      await fn();
    } catch (err) {
      logger.warn(`roll_call schema patch 步驟失敗：${label}`, {
        error: err?.message || String(err),
        module: "schemaPatches",
      });
    }
  };

  // 1) 核心表先建齊（含排班）；後續遷移失敗不得擋 roster_dates
  await pool.query(`
    CREATE TABLE IF NOT EXISTS roll_call_rules (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      window_start TIME NOT NULL,
      window_end TIME NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (window_end <> window_start)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_roll_call_rules_location
    ON roll_call_rules(location_id)
  `);
  await runPatchStep("roll_call_rules updated_at trigger", () =>
    createUpdatedAtTrigger(pool, "roll_call_rules"),
  );
  // 多規則寫入前必須清掉舊 unique，否則 PUT …/rules 會 23505／衝突
  await dropRollCallRulesLocationUnique(pool);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS roll_call_sessions (
      id SERIAL PRIMARY KEY,
      rule_id INTEGER NOT NULL REFERENCES roll_call_rules(id) ON DELETE CASCADE,
      session_date DATE NOT NULL,
      status VARCHAR(16) NOT NULL CHECK (status IN ('open', 'closed')),
      opened_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      closed_at TIMESTAMPTZ,
      stats_reset_at TIMESTAMPTZ,
      UNIQUE (rule_id, session_date)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_roll_call_sessions_date
    ON roll_call_sessions(session_date DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS roll_call_attendance (
      id SERIAL PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES roll_call_sessions(id) ON DELETE CASCADE,
      person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
      employee_no VARCHAR(64) NOT NULL,
      full_name VARCHAR(200),
      status VARCHAR(16) NOT NULL CHECK (status IN ('pending', 'present', 'absent', 'leave')),
      source VARCHAR(16) CHECK (source IS NULL OR source IN ('face', 'manual')),
      checked_in_at TIMESTAMPTZ,
      event_id BIGINT,
      UNIQUE (session_id, person_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_roll_call_attendance_session
    ON roll_call_attendance(session_id)
  `);

  // 週曆排班：人員×日期→規則；roster_dates＝已啟用排班之日（全日排休仍標記）
  await pool.query(`
    CREATE TABLE IF NOT EXISTS roll_call_assignments (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
      assignment_date DATE NOT NULL,
      rule_id INTEGER NOT NULL REFERENCES roll_call_rules(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (location_id, person_id, assignment_date)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_roll_call_assignments_location_date
    ON roll_call_assignments(location_id, assignment_date)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_roll_call_assignments_rule_date
    ON roll_call_assignments(rule_id, assignment_date)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS roll_call_roster_dates (
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      roster_date DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (location_id, roster_date)
    )
  `);
  await runPatchStep("roll_call_assignments updated_at trigger", () =>
    createUpdatedAtTrigger(pool, "roll_call_assignments"),
  );

  // 2) 舊欄位／約束遷移（失敗只記 log，不擋開機）
  await runPatchStep("drop roll_call_rules.device_ids", () =>
    pool.query(`ALTER TABLE roll_call_rules DROP COLUMN IF EXISTS device_ids`),
  );
  await runPatchStep("roll_call_rules window_neq check", () =>
    pool.query(`
      DO $$
      DECLARE
        r RECORD;
      BEGIN
        FOR r IN
          SELECT c.conname
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          WHERE t.relname = 'roll_call_rules'
            AND c.contype = 'c'
            AND pg_get_constraintdef(c.oid) ~ 'window_end\\s*>\\s*window_start'
            AND pg_get_constraintdef(c.oid) !~ '<>'
        LOOP
          EXECUTE format('ALTER TABLE roll_call_rules DROP CONSTRAINT IF EXISTS %I', r.conname);
        END LOOP;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'roll_call_rules_window_neq'
        ) THEN
          ALTER TABLE roll_call_rules
            ADD CONSTRAINT roll_call_rules_window_neq CHECK (window_end <> window_start);
        END IF;
      END $$
    `),
  );
  await runPatchStep("drop roll_call_sessions window columns", () =>
    pool.query(`
      ALTER TABLE roll_call_sessions
        DROP COLUMN IF EXISTS window_start,
        DROP COLUMN IF EXISTS window_end
    `),
  );
  await runPatchStep("drop roll_call_attendance group columns", () =>
    pool.query(`
      ALTER TABLE roll_call_attendance
        DROP COLUMN IF EXISTS person_group_id,
        DROP COLUMN IF EXISTS group_name
    `),
  );
  await runPatchStep("roll_call_sessions.stats_reset_at", () =>
    pool.query(`
      ALTER TABLE roll_call_sessions
        ADD COLUMN IF NOT EXISTS stats_reset_at TIMESTAMPTZ
    `),
  );
  await runPatchStep("roll_call_attendance status leave check", () =>
    pool.query(`
      DO $$
      DECLARE
        r RECORD;
      BEGIN
        FOR r IN
          SELECT c.conname
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          WHERE t.relname = 'roll_call_attendance'
            AND c.contype = 'c'
            AND pg_get_constraintdef(c.oid) ILIKE '%pending%'
            AND pg_get_constraintdef(c.oid) NOT ILIKE '%leave%'
        LOOP
          EXECUTE format('ALTER TABLE roll_call_attendance DROP CONSTRAINT IF EXISTS %I', r.conname);
        END LOOP;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'roll_call_attendance_status_check'
        ) THEN
          ALTER TABLE roll_call_attendance
            ADD CONSTRAINT roll_call_attendance_status_check
            CHECK (status IN ('pending', 'present', 'absent', 'leave'));
        END IF;
      END $$
    `),
  );
  // 規則不再存適用星期（誰哪天上哪班由排班決定）。
  // 硬步驟：新程式 INSERT 已不含 weekdays；若欄位殘留會寫入失敗，不可 soft-fail 略過。
  await pool.query(
    `ALTER TABLE roll_call_rules DROP COLUMN IF EXISTS weekdays`,
  );
}

async function normalizePersonDeviceSyncStatuses(pool) {
  const tableCheck = await pool.query(`
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'person_device_sync_states'
    LIMIT 1
  `);
  if (!tableCheck.rows?.length) return { updated: 0 };

  const result = await pool.query(`
    UPDATE person_device_sync_states
    SET
      user_info_status = CASE
        WHEN user_info_status IN ('synced', 'unchanged') THEN 'success'
        WHEN user_info_status IS NULL OR user_info_status IN ('pending', 'success', 'failed') THEN user_info_status
        ELSE 'pending'
      END,
      face_status = CASE
        WHEN face_status IN ('synced', 'unchanged') THEN 'success'
        WHEN face_status IS NULL OR face_status IN ('pending', 'success', 'failed') THEN face_status
        ELSE 'pending'
      END,
      card_status = CASE
        WHEN card_status IN ('synced', 'unchanged') THEN 'success'
        WHEN card_status IS NULL OR card_status IN ('pending', 'success', 'failed') THEN card_status
        ELSE 'pending'
      END,
      fingerprint_status = CASE
        WHEN fingerprint_status IN ('synced', 'unchanged') THEN 'success'
        WHEN fingerprint_status IS NULL OR fingerprint_status IN ('pending', 'success', 'failed') THEN fingerprint_status
        ELSE 'pending'
      END
    WHERE user_info_status IS NOT NULL AND user_info_status NOT IN ('pending', 'success', 'failed')
       OR face_status IS NOT NULL AND face_status NOT IN ('pending', 'success', 'failed')
       OR card_status IS NOT NULL AND card_status NOT IN ('pending', 'success', 'failed')
       OR fingerprint_status IS NOT NULL AND fingerprint_status NOT IN ('pending', 'success', 'failed')
  `);

  // 持久化欄位僅允許 pending|success|failed|NULL
  const statusCols = [
    "user_info_status",
    "face_status",
    "card_status",
    "fingerprint_status",
  ];
  for (const col of statusCols) {
    const constraint = `chk_person_device_sync_states_${col}`;
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = '${constraint}'
        ) THEN
          ALTER TABLE person_device_sync_states
            ADD CONSTRAINT ${constraint}
            CHECK (
              ${col} IS NULL
              OR ${col} IN ('pending', 'success', 'failed')
            );
        END IF;
      END $$
    `);
  }

  return { updated: result.rowCount || 0 };
}

/** 既有庫：persons.custom_fields（人員自訂欄位值；平台專用） */
async function ensurePersonsCustomFieldsColumn(pool) {
  await pool.query(`
    ALTER TABLE persons
      ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
}

/** 既有庫：devices.enabled（預設啟用；停用後略過背景訂閱／佈防／探測） */

/** 既有庫：人流 system_config 移除 accessControlGroups（門禁名單改 person_location_access） */
async function stripPeopleCountingAccessControlGroups(pool) {
  await pool.query(`
    UPDATE location_systems
    SET system_config = (system_config
      - 'accessControlGroups'
      - 'access_control_groups')
    WHERE system_type = 'people_counting'
      AND (
        system_config ? 'accessControlGroups'
        OR system_config ? 'access_control_groups'
      )
  `);
}

async function ensureDevicesEnabledColumn(pool) {
  await pool.query(`
    ALTER TABLE devices
      ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_devices_enabled ON devices(enabled)
  `);
}

/** 舊版首登改密旗標，供升級時辨認待改密的平台管理員。 */
async function ensureUsersMustChangePasswordColumn(pool) {
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE
  `);
}

/**
 * 將 devices.config.password 明文改為 enc:v1:…（可重跑；已加密略過）
 * @returns {Promise<number>} 轉換筆數
 */
async function migrateDeviceConfigPasswords(pool) {
  const {
    ENC_PREFIX,
    encryptPlainPassword,
  } = require("../utils/deviceConfigCrypto");
  const result = await pool.query(`
    SELECT id, config->>'password' AS password
    FROM devices
    WHERE jsonb_typeof(config->'password') = 'string'
      AND config->>'password' <> ''
      AND config->>'password' NOT LIKE $1
  `, [`${ENC_PREFIX}%`]);
  const rows = result.rows || result || [];
  let migrated = 0;
  for (const row of rows) {
    const { rowCount } = await pool.query(
      `UPDATE devices
       SET config = jsonb_set(config, '{password}', to_jsonb($1::text))
       WHERE id = $2 AND config->>'password' = $3`,
      [encryptPlainPassword(row.password), row.id, row.password],
    );
    migrated += rowCount;
  }
  return migrated;
}

/** 既有庫：多媒體資訊牆席次（1 指紋＝1 台；seat_token_hash 綁本機憑證） */
async function ensureMultimediaWallSeatsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS multimedia_wall_seats (
      fingerprint VARCHAR(64) PRIMARY KEY,
      hostname VARCHAR(255),
      registered_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      seat_token_hash VARCHAR(64)
    )
  `);
  await pool.query(`
    ALTER TABLE multimedia_wall_seats
      ADD COLUMN IF NOT EXISTS seat_token_hash VARCHAR(64)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_multimedia_wall_seats_last_seen
    ON multimedia_wall_seats(last_seen_at DESC)
  `);
}

/**
 * 保全排程：舊「列綁 location_id」→「規則表＋_locations」；新裝若已是新形狀則只確保表存在。
 * 遷移：每舊列保留同一 rule id，寫入綁定後再 DROP location_id。
 */
async function ensureSecurityScheduleRulesTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS security_schedule_rules (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80),
      days_of_week INTEGER[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6]::INTEGER[],
      window_start TIME NOT NULL,
      window_end TIME NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (window_end <> window_start)
    )
  `);
  await createUpdatedAtTrigger(pool, "security_schedule_rules");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS security_schedule_rule_locations (
      rule_id INTEGER NOT NULL REFERENCES security_schedule_rules(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      PRIMARY KEY (rule_id, location_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_security_schedule_rule_locations_location
    ON security_schedule_rule_locations(location_id)
  `);

  const legacyCols = await pool.query(`
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'security_schedule_rules'
      AND column_name = 'location_id'
    LIMIT 1
  `);
  if (!legacyCols.rows?.length) return;

  await pool.query(`
    INSERT INTO security_schedule_rule_locations (rule_id, location_id)
    SELECT id, location_id
    FROM security_schedule_rules
    WHERE location_id IS NOT NULL
    ON CONFLICT DO NOTHING
  `);
  await pool.query(`DROP INDEX IF EXISTS idx_security_schedule_rules_location`);
  await pool.query(`
    ALTER TABLE security_schedule_rules DROP COLUMN IF EXISTS location_id
  `);
}

async function ensureLightingScheduleTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lighting_schedule_rules (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80),
      days_of_week INTEGER[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6]::INTEGER[],
      on_time TIME NOT NULL,
      off_time TIME NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (on_time <> off_time)
    )
  `);
  await createUpdatedAtTrigger(pool, "lighting_schedule_rules");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lighting_schedule_rule_locations (
      rule_id INTEGER NOT NULL REFERENCES lighting_schedule_rules(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      PRIMARY KEY (rule_id, location_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_lighting_schedule_rule_locations_location
    ON lighting_schedule_rule_locations(location_id)
  `);
}

async function ensureHvacScheduleTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hvac_schedule_rules (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80),
      days_of_week INTEGER[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6]::INTEGER[],
      on_time TIME NOT NULL,
      off_time TIME NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (on_time <> off_time)
    )
  `);
  await createUpdatedAtTrigger(pool, "hvac_schedule_rules");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hvac_schedule_rule_locations (
      rule_id INTEGER NOT NULL REFERENCES hvac_schedule_rules(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      PRIMARY KEY (rule_id, location_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_hvac_schedule_rule_locations_location
    ON hvac_schedule_rule_locations(location_id)
  `);
}

async function ensurePersonSyncJobTypePersonSync(pool) {
  await pool.query(`
    DO $$
    DECLARE
      r RECORD;
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'person_sync_jobs'
      ) THEN
        RETURN;
      END IF;
      FOR r IN
        SELECT con.conname AS cname
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        WHERE rel.relname = 'person_sync_jobs'
          AND con.contype = 'c'
          AND (
            con.conname ILIKE '%job_type%'
            OR pg_get_constraintdef(con.oid) ILIKE '%job_type%'
          )
      LOOP
        EXECUTE format('ALTER TABLE person_sync_jobs DROP CONSTRAINT %I', r.cname);
      END LOOP;
      ALTER TABLE person_sync_jobs
        ADD CONSTRAINT person_sync_jobs_job_type_check
        CHECK (job_type IN (
          'sync_location',
          'sync_all_locations',
          'elevator_sync_location',
          'person_sync'
        ));
    END $$;
  `);
}

async function applySchemaPatches(pool) {
  if (!pool) return;
  await ensureAlertSourceEnumValues(pool);
  await ensureEnergyTables(pool);
  await ensureExternalIntegrationTables(pool);
  await ensureOperationalEventsTable(pool);
  await ensureVideoIntercomTypeCode(pool);
  await stripPeopleCountingAccessControlGroups(pool);
  await ensureDevicesEnabledColumn(pool);
  await ensureUsersMustChangePasswordColumn(pool);
  const devicePasswordMigrated = await migrateDeviceConfigPasswords(pool);
  await ensurePersonsCustomFieldsColumn(pool);
  await ensureIntercomLocationSystemType(pool);
  await ensureSecurityScheduleRulesTable(pool);
  await ensureLightingScheduleTables(pool);
  await ensureHvacScheduleTables(pool);
  await ensureRollCallTables(pool);
  await ensurePersonSyncJobTypePersonSync(pool);
  const deviceSyncStatusNorm = await normalizePersonDeviceSyncStatuses(pool);
  await ensureAlertAccessDoorDeviceIds(pool);
  await ensureAlertCameraLinkageNvrTrackIds(pool);
  await ensureAlertSipRingLinkagesTable(pool);
  await ensureAlertElevatorCallLinkagesTable(pool);
  await ensureAlertLinkageJobsTable(pool);
  await ensureAlertActionJobsTable(pool);
  await ensureIsapiFaceContrastEventsTable(pool);
  await ensureIsapiThermalAlarmEventsTable(pool);
  await ensurePdaScanEventsTable(pool);
  await ensureGarmentTables(pool);
  await ensureIsapiAccessEventsDeviceId(pool);
  await ensureAlertRulesMessageTemplateColumns(pool);
  await ensureMultimediaWallSeatsTable(pool);
  const clearedResolvedIgnored = await clearResolvedAlertIgnoredFields(pool);
  const energyRulesMigration = await migrateEnergySettingsToAlertRules(pool);
  const energyAlertRuleSync = await syncEnergyAlertRuleCatalog(pool);
  const securityAlertRuleSync = await syncSecurityAlertRuleCatalog(pool);
  const migratedSensorModels = await migrateLegacySensorModelConfigs(pool);
  // device_models catalog：見 migrateSchema（ensureArchiveSchema 之後）
  logger.info("schema patches 已套用", {
    module: "schemaPatches",
    clearedResolvedIgnored,
    deviceSyncStatusNorm,
    energyRulesMigration,
    energyAlertRuleSync,
    securityAlertRuleSync,
    migratedSensorModels,
    devicePasswordMigrated,
  });
}

module.exports = {
  ALERT_SOURCE_ENUM_VALUES,
  ensureEnumValue,
  ensureAlertSourceEnumValues,
  ensureEnergyTables,
  ensureExternalIntegrationTables,
  ensureRecordExportRunTracking,
  ensureOperationalEventsTable,
  migrateLegacyNvrTypeCodeToCamera,
  ensureVideoIntercomTypeCode,
  stripPeopleCountingAccessControlGroups,
  ensureDevicesEnabledColumn,
  ensureUsersMustChangePasswordColumn,
  migrateDeviceConfigPasswords,
  ensurePersonsCustomFieldsColumn,
  ensureIntercomLocationSystemType,
  ensureAlertAccessDoorDeviceIds,
  ensureAlertCameraLinkageNvrTrackIds,
  ensureAlertSipRingLinkagesTable,
  ensureAlertElevatorCallLinkagesTable,
  ensureAlertLinkageJobsTable,
  ensureAlertActionJobsTable,
  ensureIsapiFaceContrastEventsTable,
  ensureIsapiThermalAlarmEventsTable,
  ensurePdaScanEventsTable,
  ensureGarmentTables,
  ensureIsapiAccessEventsDeviceId,
  ensureAlertRulesMessageTemplateColumns,
  ensureMultimediaWallSeatsTable,
  migrateLegacySensorModelConfigs,
  dropRollCallRulesLocationUnique,
  ensureRollCallTables,
  ensureLightingScheduleTables,
  ensureHvacScheduleTables,
  ensureSecurityScheduleRulesTable,
  applySchemaPatches,
};
