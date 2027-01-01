PRAGMA foreign_keys = ON;

-- Identity and access
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN (
        'owner','admin','manager','staff','customer','affiliate'
    )),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active','pending','suspended','disabled')),
    email_verified_at TEXT,
    last_login_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT,
    revoked_at TEXT,
    ip_hash TEXT,
    user_agent TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    ip_hash TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Customer and delivery operations
CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    user_id TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL,
    company_name TEXT,
    contact_name TEXT NOT NULL,
    email TEXT NOT NULL COLLATE NOCASE,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active','inactive','blocked')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN (
            'pending','active','on_hold','review','completed','cancelled'
        )),
    start_date TEXT,
    due_date TEXT,
    completed_at TEXT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS project_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo'
        CHECK(status IN ('todo','in_progress','blocked','review','done')),
    priority TEXT NOT NULL DEFAULT 'normal'
        CHECK(priority IN ('low','normal','high','urgent')),
    assigned_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    due_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Customer support and resolution
CREATE TABLE IF NOT EXISTS support_tickets (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    subject TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'general',
    priority TEXT NOT NULL DEFAULT 'normal'
        CHECK(priority IN ('low','normal','high','urgent')),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK(status IN (
            'open','in_progress','waiting_customer','resolved','closed'
        )),
    assigned_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS ticket_messages (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    sender_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    message TEXT NOT NULL,
    is_internal INTEGER NOT NULL DEFAULT 0 CHECK(is_internal IN (0,1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Billing and payment records
CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    invoice_number TEXT NOT NULL UNIQUE,
    currency TEXT NOT NULL DEFAULT 'INR' CHECK(length(currency) = 3),
    subtotal_minor INTEGER NOT NULL CHECK(subtotal_minor >= 0),
    tax_minor INTEGER NOT NULL DEFAULT 0 CHECK(tax_minor >= 0),
    total_minor INTEGER NOT NULL CHECK(total_minor >= 0),
    status TEXT NOT NULL DEFAULT 'draft'
        CHECK(status IN (
            'draft','issued','partially_paid','paid','overdue','void','refunded'
        )),
    issued_at TEXT,
    due_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS invoice_items (
    id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    unit_amount_minor INTEGER NOT NULL CHECK(unit_amount_minor >= 0),
    line_total_minor INTEGER NOT NULL CHECK(line_total_minor >= 0)
);

CREATE TABLE IF NOT EXISTS payment_events (
    id TEXT PRIMARY KEY,
    invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
    provider TEXT NOT NULL,
    provider_event_id TEXT UNIQUE,
    event_type TEXT NOT NULL,
    amount_minor INTEGER CHECK(amount_minor IS NULL OR amount_minor >= 0),
    currency TEXT CHECK(currency IS NULL OR length(currency) = 3),
    status TEXT NOT NULL DEFAULT 'received'
        CHECK(status IN ('received','processed','failed','ignored')),
    payload_json TEXT NOT NULL DEFAULT '{}',
    received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TEXT
);

-- Affiliate and partner ecosystem
CREATE TABLE IF NOT EXISTS affiliates (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
    referral_code TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','active','suspended','rejected')),
    commission_basis_points INTEGER NOT NULL DEFAULT 0
        CHECK(commission_basis_points BETWEEN 0 AND 10000),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS affiliate_referrals (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE RESTRICT,
    customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
    lead_id TEXT REFERENCES leads(id) ON DELETE SET NULL,
    referral_code TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'direct',
    status TEXT NOT NULL DEFAULT 'recorded'
        CHECK(status IN ('recorded','qualified','converted','rejected')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    converted_at TEXT
);

CREATE TABLE IF NOT EXISTS affiliate_commissions (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE RESTRICT,
    referral_id TEXT REFERENCES affiliate_referrals(id) ON DELETE SET NULL,
    invoice_id TEXT REFERENCES invoices(id) ON DELETE RESTRICT,
    amount_minor INTEGER NOT NULL CHECK(amount_minor >= 0),
    currency TEXT NOT NULL DEFAULT 'INR' CHECK(length(currency) = 3),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','approved','payable','paid','reversed')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    approved_at TEXT,
    paid_at TEXT
);

CREATE TABLE IF NOT EXISTS affiliate_payouts (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE RESTRICT,
    amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
    currency TEXT NOT NULL DEFAULT 'INR' CHECK(length(currency) = 3),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','processing','paid','failed','cancelled')),
    reference TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TEXT
);

-- In-app notification records
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    entity_type TEXT,
    entity_id TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Operational indexes
CREATE INDEX IF NOT EXISTS idx_sessions_user_expiry
    ON sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_audit_actor_created
    ON audit_logs(actor_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_entity
    ON audit_logs(entity_type, entity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_customers_email
    ON customers(email);
CREATE INDEX IF NOT EXISTS idx_projects_customer_status
    ON projects(customer_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status
    ON project_tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee
    ON project_tasks(assigned_user_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_customer_status
    ON support_tickets(customer_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_assignee_status
    ON support_tickets(assigned_user_id, status);
CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket
    ON ticket_messages(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS idx_invoices_customer_status
    ON invoices(customer_id, status);
CREATE INDEX IF NOT EXISTS idx_payment_invoice
    ON payment_events(invoice_id, received_at);
CREATE INDEX IF NOT EXISTS idx_referrals_affiliate_status
    ON affiliate_referrals(affiliate_id, status);
CREATE INDEX IF NOT EXISTS idx_commissions_affiliate_status
    ON affiliate_commissions(affiliate_id, status);
CREATE INDEX IF NOT EXISTS idx_payouts_affiliate_status
    ON affiliate_payouts(affiliate_id, status);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
    ON notifications(user_id, read_at, created_at);
