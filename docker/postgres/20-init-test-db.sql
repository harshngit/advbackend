-- Runs once, when the postgres volume is first initialised.
-- Creates the database used by `npm test` alongside the development database.
CREATE DATABASE advocatesos_test;
\connect advocatesos_test
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
