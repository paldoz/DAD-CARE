import pool from '@/lib/db';
import { NextResponse } from 'next/server';
import { logAudit } from '@/lib/audit';
import { requireSession } from '@/lib/require-session';
import { revalidatePath, revalidateTag } from 'next/cache';
import { trackApiRoute } from '@/lib/egress-tracker';
import { executeCustomerReorder } from '@/lib/customer-reorder-db';
import { z } from 'zod';

const reorderSchema = z
    .object({
        customerId: z.string().min(1, 'Customer ID is required'),
        targetPosition: z.union([z.number(), z.string()]).optional(),
        // Legacy field alias: treated identically as canonical 1-based global active position
        targetCode: z.union([z.number(), z.string()]).optional(),
    })
    .refine(
        (data) => data.targetPosition !== undefined || data.targetCode !== undefined,
        { message: 'Target position is required' }
    );

export const POST = trackApiRoute('/api/customers/reorder', async (request: Request) => {
    const { session, errorResponse } = await requireSession(request);
    if (errorResponse) return errorResponse;

    if (session.role !== 'SUPER_ADMIN') {
        return NextResponse.json({ error: 'Only Super Admin can reorder customers' }, { status: 403 });
    }

    try {
        const body = await request.json();
        const parsed = reorderSchema.safeParse(body);
        if (!parsed.success) {
            return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
        }

        const rawTarget =
            parsed.data.targetPosition !== undefined
                ? parsed.data.targetPosition
                : parsed.data.targetCode;
        const { customerId } = parsed.data;

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const rotation = await executeCustomerReorder(client, customerId, rawTarget);

            if (!rotation.changed) {
                await client.query('ROLLBACK');
                return NextResponse.json({
                    success: true,
                    changed: false,
                    fromPosition: rotation.fromPosition,
                    newPosition: rotation.targetPosition,
                    oldCode: rotation.oldCode,
                    newCode: rotation.newCode,
                    totalActive: rotation.totalActive,
                });
            }

            await client.query('COMMIT');

            await logAudit(
                request,
                'REORDER_CUSTOMER',
                `Reordered customer ${customerId} from global position #${rotation.fromPosition} (code ${rotation.oldCode}) to #${rotation.targetPosition} (code ${rotation.newCode})`
            );

            // Revalidate Next.js server caches immediately (expire: 0 for Next 16)
            revalidatePath('/api/customers');
            revalidatePath('/api/daily-book-init');
            revalidateTag('customers', { expire: 0 });
            revalidateTag('daily-book-init', { expire: 0 });
            revalidateTag('dashboard', { expire: 0 });

            return NextResponse.json({
                success: true,
                changed: true,
                fromPosition: rotation.fromPosition,
                newPosition: rotation.targetPosition,
                oldCode: rotation.oldCode,
                newCode: rotation.newCode,
                totalActive: rotation.totalActive,
                updatedCount: rotation.updates.length,
            });
        } catch (err: any) {
            await client.query('ROLLBACK');

            // Validation / business errors should return 400 with exact reason (never clamp)
            const msg = err?.message || 'Failed to reorder customer';
            if (
                msg.includes('Target position') ||
                msg.includes('No active customers') ||
                msg.includes('not found') ||
                msg.includes('non-numeric')
            ) {
                return NextResponse.json({ error: msg }, { status: 400 });
            }
            throw err;
        } finally {
            client.release();
        }
    } catch (error: any) {
        console.error('Reorder Customer Error:', error);
        return NextResponse.json(
            { error: error.message || 'Failed to reorder customer' },
            { status: 500 }
        );
    }
});
