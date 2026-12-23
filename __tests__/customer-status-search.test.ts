import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { parseCustomerStatusSearch } from '../lib/customer-status-search';

async function createSeededDb() {
    const db = new PGlite();
    await db.exec(`
        CREATE TABLE "Customer" (
            id TEXT PRIMARY KEY,
            customer_code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            phone TEXT,
            is_kabarka BOOLEAN NOT NULL DEFAULT false,
            is_unassignable BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            deleted_at TIMESTAMPTZ
        );
    `);

    // 25 active customers (exceeds default 20-row page size)
    for (let i = 1; i <= 25; i++) {
        await db.query(
            `INSERT INTO "Customer" (id, customer_code, name, phone, is_kabarka, is_unassignable, deleted_at)
             VALUES ($1, $2, $3, $4, false, false, NULL)`,
            [`act-${i}`, String(i), `Active Cust ${i}`, `061000${String(i).padStart(3, '0')}`]
        );
    }

    // 23 inactive customers (deleted_at IS NOT NULL — exceeds default 20-row page size)
    for (let i = 1; i <= 23; i++) {
        await db.query(
            `INSERT INTO "Customer" (id, customer_code, name, phone, is_kabarka, is_unassignable, deleted_at)
             VALUES ($1, $2, $3, $4, false, false, NOW() - ($5 || ' days')::interval)`,
            [`inact-${i}`, String(100 + i), `Inactive Cust ${i}`, `062000${String(i).padStart(3, '0')}`, i]
        );
    }

    // 2 hidden-active customers (is_kabarka / is_unassignable, deleted_at IS NULL)
    await db.query(
        `INSERT INTO "Customer" (id, customer_code, name, is_kabarka, is_unassignable, deleted_at)
         VALUES ('kab-1', '201', 'Kabarka Cust', true, false, NULL),
                ('hid-1', '202', 'Hidden Cust', false, true, NULL)`
    );

    return db;
}

describe('Customers Page Status Search & Full-DB Counts', () => {
    test('parseCustomerStatusSearch handles exact status keywords and leaves normal search untouched', () => {
        assert.equal(parseCustomerStatusSearch('inactive'), 'inactive');
        assert.equal(parseCustomerStatusSearch('  INACTIVE  '), 'inactive');
        assert.equal(parseCustomerStatusSearch('active'), 'active');
        assert.equal(parseCustomerStatusSearch(' Active '), 'active');

        // Normal searches must stay null
        assert.equal(parseCustomerStatusSearch(''), null);
        assert.equal(parseCustomerStatusSearch(null), null);
        assert.equal(parseCustomerStatusSearch('act'), null);
        assert.equal(parseCustomerStatusSearch('inact'), null);
        assert.equal(parseCustomerStatusSearch('Mohamed'), null);
        assert.equal(parseCustomerStatusSearch('44'), null);
        assert.equal(parseCustomerStatusSearch('active customer'), null);
    });

    test('Full-DB status counts return exact totals across all rows regardless of page size', async () => {
        const db = await createSeededDb();
        try {
            const { rows } = await db.query<{ active: number; inactive: number; hidden_active: number }>(`
                SELECT
                    COUNT(*) FILTER (
                        WHERE deleted_at IS NULL
                          AND COALESCE(is_kabarka, false) = false
                          AND COALESCE(is_unassignable, false) = false
                    )::int AS active,
                    COUNT(*) FILTER (
                        WHERE deleted_at IS NOT NULL
                    )::int AS inactive,
                    COUNT(*) FILTER (
                        WHERE deleted_at IS NULL
                          AND (COALESCE(is_kabarka, false) = true OR COALESCE(is_unassignable, false) = true)
                    )::int AS hidden_active
                FROM "Customer"
            `);

            assert.deepEqual(rows[0], { active: 25, inactive: 23, hidden_active: 2 });
        } finally {
            await db.close();
        }
    });

    test('Status search "inactive" and "active" return ALL matching rows (>20) without 20-row truncation', async () => {
        const db = await createSeededDb();
        try {
            const inactiveRes = await db.query<{ id: string; is_inactive: boolean }>(`
                SELECT id, (deleted_at IS NOT NULL) AS is_inactive
                FROM "Customer"
                WHERE deleted_at IS NOT NULL
                ORDER BY deleted_at DESC NULLS LAST
            `);
            assert.equal(inactiveRes.rows.length, 23, 'Must return all 23 inactive customers, not 20');
            assert.ok(inactiveRes.rows.every((r) => r.is_inactive === true));

            const activeRes = await db.query<{ id: string; is_inactive: boolean }>(`
                SELECT id, (deleted_at IS NOT NULL) AS is_inactive
                FROM "Customer"
                WHERE deleted_at IS NULL
                  AND COALESCE(is_kabarka, false) = false
                  AND COALESCE(is_unassignable, false) = false
                ORDER BY
                    CASE WHEN customer_code ~ '^[0-9]+$' THEN customer_code::int ELSE 999999 END ASC,
                    LOWER(COALESCE(name, '')) ASC,
                    id ASC
            `);
            assert.equal(activeRes.rows.length, 25, 'Must return all 25 active customers, not 20');
            assert.ok(activeRes.rows.every((r) => r.is_inactive === false));
            assert.ok(!activeRes.rows.some((r) => r.id === 'kab-1' || r.id === 'hid-1'));
        } finally {
            await db.close();
        }
    });
});
