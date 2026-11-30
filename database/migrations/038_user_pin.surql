-- Migration 038: per-user container pin
--
-- kg_session_start can pin the caller to one container: kg_node_create then defaults to it and
-- refuses another. Sessions are shared by every user of a tenant (the active session is the
-- tenant's newest open one), so the pin cannot live on the session: another user starting a
-- session would replace it. It is stored per user instead, one row per (tenant, user), written by
-- kg_session_start (set or cleared) and cleared by kg_session_end.
--
-- New table, nothing existing is touched. A user can only read and write their own row; there is
-- no delete (a pin is cleared by setting container to NONE).
--
-- Rollback: REMOVE TABLE IF EXISTS user_pin;
DEFINE TABLE OVERWRITE user_pin TYPE NORMAL SCHEMAFULL PERMISSIONS FOR select, create, update WHERE tenant = type::record('tenant', $auth.tenantId) AND user = $auth.sub, FOR delete NONE;
DEFINE FIELD OVERWRITE container ON user_pin TYPE none | record<container> PERMISSIONS FULL;
DEFINE FIELD OVERWRITE pinned_at ON user_pin TYPE datetime DEFAULT time::now() PERMISSIONS FULL;
DEFINE FIELD OVERWRITE tenant ON user_pin TYPE record<tenant> PERMISSIONS FULL;
DEFINE FIELD OVERWRITE user ON user_pin TYPE string PERMISSIONS FULL;
DEFINE INDEX OVERWRITE user_pin_owner ON user_pin FIELDS tenant, user UNIQUE;
