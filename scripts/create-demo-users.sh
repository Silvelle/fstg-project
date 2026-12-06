#!/bin/sh
# Creates (or restores) the four role accounts and gives them one shared password.
# Usage: sh scripts/create-demo-users.sh [PASSWORD]   (default: user12345678)
# For a local stand only: every account gets the same password.
set -eu
cd "$(dirname "$0")/.."
password="${1:-user12345678}"

docker compose exec -T db psql -v ON_ERROR_STOP=1 -q -U fztg -d as_fztg <<'SQL'
INSERT INTO users(department, login, password_hash, full_name, email, role, approval_order) VALUES
  ('Логистика', 'dispatcher.demo', '!LOGIN_DISABLED!', 'Диспетчер (пример)', 'dispatcher@example.invalid', 'dispatcher', NULL),
  ('Логистика', 'approver.demo', '!LOGIN_DISABLED!', 'Согласующий (пример)', 'approver@example.invalid', 'approver', 1),
  ('Транспорт', 'transport.demo', '!LOGIN_DISABLED!', 'Специалист транспорта (пример)', 'transport@example.invalid', 'transport', NULL),
  ('ИТ', 'admin.demo', '!LOGIN_DISABLED!', 'Администратор (пример)', 'admin@example.invalid', 'admin', NULL)
ON CONFLICT (login) DO UPDATE SET
  department = EXCLUDED.department, full_name = EXCLUDED.full_name, email = EXCLUDED.email,
  role = EXCLUDED.role, approval_order = EXCLUDED.approval_order,
  is_active = true, must_change_password = false, failed_logins = 0, locked_until = NULL;
SQL

for login in dispatcher.demo approver.demo transport.demo admin.demo; do
    printf '%s\n' "$password" | docker compose exec -T backend fztg-server set-password "$login"
done
echo "Готово. Логины: dispatcher.demo approver.demo transport.demo admin.demo; пароль: $password"
