-- One owner, one active browser exchange and one encrypted grant per namespace.
CREATE TABLE voice_pairings (
  owner TEXT PRIMARY KEY NOT NULL,
  generation TEXT NOT NULL, accepted_generation TEXT, claimed INTEGER NOT NULL DEFAULT 0,
  state_hash TEXT NOT NULL, browser_hash TEXT NOT NULL,
  verifier_sealed TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE TABLE voice_grants (
  owner TEXT PRIMARY KEY NOT NULL,
  generation TEXT NOT NULL,
  token_sealed TEXT NOT NULL, expires_at INTEGER NOT NULL,
  draft_id TEXT, request_id TEXT, item_count INTEGER, prepare_until INTEGER NOT NULL DEFAULT 0
) STRICT;
