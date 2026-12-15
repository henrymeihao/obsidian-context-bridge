CREATE TABLE IF NOT EXISTS working_context (
 vault TEXT NOT NULL, owner TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT NOT NULL,
 event_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 deny INTEGER NOT NULL CHECK(deny BETWEEN 0 AND 15),
 paused INTEGER NOT NULL CHECK(paused IN (0,1)),
 touched INTEGER NOT NULL, expires INTEGER NOT NULL,
 PRIMARY KEY(vault,owner,project,task_id)
);
