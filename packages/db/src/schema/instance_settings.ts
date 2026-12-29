// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, integer } from 'drizzle-orm/pg-core';

/**
 * The singleton holds instance-wide settings. NULL means no quota for max_*
 * and automatic sizing for deploy_concurrency.
 */
export const instance_settings = pgTable('instance_settings', {
  id: text('id').primaryKey(), // always 'singleton'
  max_apps_per_user: integer('max_apps_per_user'),
  max_total_memory_mb: integer('max_total_memory_mb'),
  max_total_cpu_cores: integer('max_total_cpu_cores'),
  deploy_concurrency: integer('deploy_concurrency'),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  check(
    'instance_settings_deploy_concurrency_range',
    sql`${table.deploy_concurrency} BETWEEN 1 AND 16`,
  ),
]);
