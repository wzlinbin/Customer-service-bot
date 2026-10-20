ALTER TABLE chat_msgs ADD COLUMN client_ip TEXT;

CREATE INDEX IF NOT EXISTS idx_chat_msgs_client_ip_created_at
    ON chat_msgs (client_ip, created_at);
