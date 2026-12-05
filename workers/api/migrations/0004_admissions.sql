CREATE TABLE admissions (
  owner TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;

INSERT INTO admissions (owner) SELECT owner FROM sheets;
