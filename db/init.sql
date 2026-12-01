CREATE TABLE teams(id SERIAL PRIMARY KEY,name TEXT NOT NULL);
INSERT INTO teams(name) VALUES('East Sales'),('West Sales');
CREATE TABLE users(id SERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN('rep','manager','marketing','support','admin')),team_id INT REFERENCES teams(id),created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE companies(id SERIAL PRIMARY KEY,name TEXT NOT NULL,industry TEXT,created_by INT REFERENCES users(id));
CREATE UNIQUE INDEX uq_company_name ON companies(lower(name));
CREATE TABLE contacts(id SERIAL PRIMARY KEY,name TEXT NOT NULL,email TEXT NOT NULL,phone TEXT,
 owner_id INT NOT NULL REFERENCES users(id),created_at TIMESTAMPTZ DEFAULT now());
CREATE UNIQUE INDEX uq_contact_email ON contacts(lower(email));   -- deduplication key
CREATE TABLE contact_companies(contact_id INT REFERENCES contacts(id) ON DELETE CASCADE,
 company_id INT REFERENCES companies(id) ON DELETE CASCADE,PRIMARY KEY(contact_id,company_id));   -- many-to-many
CREATE TABLE opportunities(id SERIAL PRIMARY KEY,title TEXT NOT NULL,amount_cents BIGINT NOT NULL CHECK(amount_cents>=0),
 stage TEXT NOT NULL DEFAULT 'lead' CHECK(stage IN('lead','qualified','proposal','negotiation','won','lost')),
 owner_id INT NOT NULL REFERENCES users(id),company_id INT REFERENCES companies(id),version INT NOT NULL DEFAULT 1,
 created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE opportunity_team(opportunity_id INT REFERENCES opportunities(id) ON DELETE CASCADE,
 user_id INT REFERENCES users(id),PRIMARY KEY(opportunity_id,user_id));   -- collaborating reps
CREATE TABLE activities(id SERIAL PRIMARY KEY,opportunity_id INT NOT NULL REFERENCES opportunities(id),
 user_id INT NOT NULL REFERENCES users(id),kind TEXT NOT NULL CHECK(kind IN('call','email','meeting','note')),
 note TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE tasks(id SERIAL PRIMARY KEY,user_id INT NOT NULL REFERENCES users(id),opportunity_id INT REFERENCES opportunities(id),
 title TEXT NOT NULL,done BOOLEAN DEFAULT false);
CREATE TABLE automation_rules(id SERIAL PRIMARY KEY,trigger_stage TEXT NOT NULL,task_title TEXT NOT NULL);
CREATE TABLE automation_runs(rule_id INT REFERENCES automation_rules(id),opportunity_id INT REFERENCES opportunities(id),
 ran_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(rule_id,opportunity_id));   -- idempotent: a rule fires once per opportunity
CREATE TABLE audit_log(id SERIAL PRIMARY KEY,user_id INT,action TEXT NOT NULL,entity TEXT NOT NULL,entity_id INT,detail TEXT,at TIMESTAMPTZ DEFAULT now());
CREATE INDEX idx_opp_owner ON opportunities(owner_id);
CREATE INDEX idx_contact_owner ON contacts(owner_id);
INSERT INTO automation_rules(trigger_stage,task_title) VALUES('won','Send onboarding kit to the new customer');
