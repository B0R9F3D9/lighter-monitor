-- 1. Таблица пользователей Telegram
CREATE TABLE IF NOT EXISTS users (
    telegram_id INTEGER PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    alert_threshold REAL NOT NULL DEFAULT 0.5,
    wizard_state TEXT DEFAULT NULL,
    muted_until INTEGER NOT NULL DEFAULT 0,
    spread_muted_until INTEGER NOT NULL DEFAULT 0,
    updates_muted_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_seen_version TEXT DEFAULT NULL,
    target_hits_threshold INTEGER NOT NULL DEFAULT 3,
    last_active_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_users_last_seen_version ON users(last_seen_version);

-- 2. Связка Many-to-Many: Пользователь <-> Отслеживаемый аккаунт Lighter (с указанием сети)
CREATE TABLE IF NOT EXISTS user_tracked_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id INTEGER NOT NULL,
    network TEXT NOT NULL DEFAULT 'rh',
    account_index INTEGER NOT NULL,
    alias TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(telegram_id, network, account_index)
);

CREATE INDEX IF NOT EXISTS idx_tracked_acc ON user_tracked_accounts(network, account_index);
CREATE INDEX IF NOT EXISTS idx_tracked_usr ON user_tracked_accounts(telegram_id);

-- 3. Кэш состояния аккаунта и позиций (содержит last_updated_at для справедливого Round-Robin)
CREATE TABLE IF NOT EXISTS account_positions_cache (
    network TEXT NOT NULL DEFAULT 'rh',
    account_index INTEGER NOT NULL,
    l1_address TEXT NOT NULL,
    collateral REAL NOT NULL,
    total_asset_value REAL NOT NULL,
    positions_json TEXT NOT NULL,
    last_updated_at INTEGER NOT NULL,
    PRIMARY KEY (network, account_index)
);

CREATE INDEX IF NOT EXISTS idx_cache_round_robin ON account_positions_cache(last_updated_at);

-- 4. Открытые позиции пользователей (актуализируются при /positions, /add_* и фоновом Round-Robin)
CREATE TABLE IF NOT EXISTS account_open_positions (
    network TEXT NOT NULL,
    account_index INTEGER NOT NULL,
    market_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    is_long INTEGER NOT NULL,
    entry_price REAL NOT NULL,
    size REAL NOT NULL,
    liquidation_price REAL NOT NULL DEFAULT 0,
    last_updated_at INTEGER NOT NULL,
    PRIMARY KEY (network, account_index, market_id)
);

CREATE INDEX IF NOT EXISTS idx_open_pos_symbol ON account_open_positions(symbol);

-- 5. Базовые отметки цен и анти-флаппинг кулдаун (Price-Driven Alerting)
CREATE TABLE IF NOT EXISTS user_token_alerts (
    telegram_id INTEGER NOT NULL,
    network TEXT NOT NULL,
    account_index INTEGER NOT NULL,
    market_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    last_price REAL NOT NULL,
    last_alerted_at INTEGER NOT NULL,
    PRIMARY KEY (telegram_id, network, account_index, market_id)
);

-- 6. Системные и операционные метрики для обсервабилити (/stats и дашборд)
CREATE TABLE IF NOT EXISTS bot_system_metrics (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- 7. Таргеты спреда Robinhood Lighter vs Lighter Core
CREATE TABLE IF NOT EXISTS user_spread_targets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('rh_cheaper', 'rh_expensive')),
    target_delta REAL NOT NULL CHECK (target_delta > 0),
    unit TEXT NOT NULL DEFAULT 'usd' CHECK (unit IN ('usd', 'bps')),
    is_active INTEGER NOT NULL DEFAULT 1,
    armed INTEGER NOT NULL DEFAULT 1,
    consecutive_hits INTEGER NOT NULL DEFAULT 0,
    muted_until INTEGER NOT NULL DEFAULT 0,
    last_alerted_at INTEGER DEFAULT NULL,
    last_spread REAL DEFAULT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(telegram_id, symbol, direction, target_delta, unit)
);

CREATE INDEX IF NOT EXISTS idx_spread_targets_active_v2 
    ON user_spread_targets(is_active, symbol);

-- 8. Мьюты алертов по отдельным символам
CREATE TABLE IF NOT EXISTS spread_symbol_mutes (
    telegram_id INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    muted_until INTEGER NOT NULL,
    PRIMARY KEY (telegram_id, symbol)
);


-- 9. RH Lighter account tiers (tier registry, shared across markets)
CREATE TABLE IF NOT EXISTS rh_tier_accounts (
    account_index TEXT PRIMARY KEY,
    tier TEXT NOT NULL DEFAULT 'unknown',
    l1_address TEXT,
    maker_rate REAL,
    maker_updated_at INTEGER,
    taker_rate REAL,
    taker_updated_at INTEGER,
    zero_streak INTEGER NOT NULL DEFAULT 0,
    trades_count INTEGER NOT NULL DEFAULT 0,
    needs_l1_lookup INTEGER NOT NULL DEFAULT 0,
    l1_checked_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rh_tier_accounts_l1
    ON rh_tier_accounts(l1_address)
    WHERE l1_address IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rh_tier_accounts_l1_queue
    ON rh_tier_accounts(needs_l1_lookup DESC, l1_checked_at ASC)
    WHERE l1_address IS NULL;

CREATE TABLE IF NOT EXISTS rh_tier_l1 (
    l1_address TEXT PRIMARY KEY,
    tier TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rh_tier_markets (
    market_id INTEGER PRIMARY KEY,
    symbol TEXT NOT NULL,
    last_trade_id TEXT,
    last_trades_at INTEGER NOT NULL DEFAULT 0,
    last_viewed_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_rh_tier_markets_poll
    ON rh_tier_markets(last_viewed_at DESC, last_trades_at ASC);
