-- Minimal legacy table for a fresh database with no dependency on the original dump's roles.
CREATE SCHEMA IF NOT EXISTS tsukibot;
CREATE TABLE IF NOT EXISTS tsukibot.profiles (coins char(1000), id char(45) UNIQUE);
