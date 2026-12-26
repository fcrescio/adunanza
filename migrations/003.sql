CREATE TABLE post_references(source INTEGER NOT NULL REFERENCES posts(id), target INTEGER NOT NULL, PRIMARY KEY(source,target));
CREATE INDEX post_references_target ON post_references(target,source);
ALTER TABLE identities ADD COLUMN avatar INTEGER REFERENCES artifacts(id);
