-- Run once after restoring a backup made with pg_dump, before starting the gateway.
--
-- Apache AGE identifies a graph by the internal number of its schema. A restore
-- gives the schema a new number but keeps the old one in AGE's own tables, so
-- every graph write then fails ("graph with oid ... does not exist"). The gateway
-- logs that as a warning and carries on. This sets the numbers right again.
-- Safe to run more than once. Needs a superuser.
BEGIN;
-- The two tables refer to each other by the number being changed.
SET LOCAL session_replication_role = replica;
UPDATE ag_catalog.ag_label AS l SET graph = g.namespace::oid
  FROM ag_catalog.ag_graph AS g WHERE l.graph = g.graphid AND g.graphid <> g.namespace::oid;
UPDATE ag_catalog.ag_graph SET graphid = namespace::oid WHERE graphid <> namespace::oid;
COMMIT;
