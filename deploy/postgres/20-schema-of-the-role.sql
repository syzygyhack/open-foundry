-- Runs once, when the database is made. Keycloak shares it with the gateway, and
-- PostgreSQL puts its tables into a schema with the name of the role, if there is one.
-- Otherwise they would be in "public" with those of the packs, where a type `Client` or
-- `Store` takes the name of one of its.
CREATE SCHEMA IF NOT EXISTS AUTHORIZATION CURRENT_USER;
