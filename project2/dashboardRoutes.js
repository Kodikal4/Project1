const express = require('express');
const router = express.Router();
const db = require('./db');

// 1. Best Customers (largest total spent on completed & paid projects)
router.get('/dashboard/best-customers', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                c.client_id,
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                COUNT(DISTINCT o.order_id) AS completed_projects,
                SUM(p.amount_paid) AS total_amount_paid
            FROM clients c
            JOIN orders o ON c.client_id = o.client_id
            JOIN bills b ON o.order_id = b.order_id
            JOIN payments p ON b.bill_id = p.bill_id
            WHERE o.status = 'Completed'
              AND b.status = 'Paid'
              AND p.status = 'Success'
            GROUP BY c.client_id, c.first_name, c.last_name
            ORDER BY total_amount_paid DESC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 2. Window Shoppers (3+ requests, never accepted a quote)
router.get('/dashboard/window-shoppers', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                c.client_id,
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                c.email,
                COUNT(DISTINCT r.request_id) AS total_requests
            FROM clients c
            JOIN flooring_requests r ON c.client_id = r.client_id
            WHERE NOT EXISTS (
                SELECT 1
                FROM flooring_requests r2
                JOIN quotes q ON r2.request_id = q.request_id
                WHERE r2.client_id = c.client_id
                  AND q.status = 'Accepted'
            )
            GROUP BY c.client_id, c.first_name, c.last_name, c.email
            HAVING COUNT(DISTINCT r.request_id) >= 3
            ORDER BY total_requests DESC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 3. This Month's Flooring Sales (user-specified month & year)
router.get('/dashboard/monthly-sales', async (req, res) => {
    const month = parseInt(req.query.month, 10);
    const year = parseInt(req.query.year, 10);

    if (!month || !year || month < 1 || month > 12) {
        return res.status(400).json({ error: 'Valid month (1-12) and year are required.' });
    }

    try {
        const [rows] = await db.query(`
            SELECT
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                r.request_id,
                o.order_id,
                o.service_address AS flooring_project,
                DATE(o.created_at) AS accepted_date,
                q.total_quoted_price AS quoted_amount,
                o.scheduled_installation_date
            FROM quotes q
            JOIN flooring_requests r ON q.request_id = r.request_id
            JOIN clients c ON r.client_id = c.client_id
            JOIN orders o ON q.quote_id = o.quote_id
            WHERE q.status = 'Accepted'
              AND MONTH(o.created_at) = ?
              AND YEAR(o.created_at) = ?
            ORDER BY o.created_at DESC
        `, [month, year]);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 4. Registered but Inactive Clients (never submitted a flooring request)
router.get('/dashboard/inactive-clients', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                c.client_id,
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                c.email,
                c.phone_number,
                c.created_at AS registered_at
            FROM clients c
            LEFT JOIN flooring_requests r ON c.client_id = r.client_id
            WHERE r.request_id IS NULL
            ORDER BY c.created_at DESC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 5. Largest Flooring Project (completed project(s) with max installed sq. ft., including ties)
router.get('/dashboard/largest-project', async (req, res) => {
    try {
        const [rows] = await db.query(`
            WITH completed_areas AS (
                SELECT
                    o.order_id,
                    CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                    o.service_address AS project_address,
                    COALESCE(o.actual_material_quantity_used, SUM(ra.total_square_footage)) AS total_square_footage,
                    o.project_completion_date AS completion_date,
                    o.agreed_price AS total_project_price
                FROM orders o
                JOIN clients c ON o.client_id = c.client_id
                JOIN quotes q ON o.quote_id = q.quote_id
                LEFT JOIN room_areas ra ON q.request_id = ra.request_id
                WHERE o.status = 'Completed'
                GROUP BY o.order_id, c.first_name, c.last_name, o.service_address,
                         o.actual_material_quantity_used, o.project_completion_date, o.agreed_price
            )
            SELECT *
            FROM completed_areas
            WHERE total_square_footage = (SELECT MAX(total_square_footage) FROM completed_areas)
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 6. Most Popular Flooring Materials (all products from largest to smallest installed sq. ft., including 0)
router.get('/dashboard/popular-materials', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                fp.product_id,
                fp.product_name,
                fp.category,
                COALESCE(SUM(
                    CASE WHEN o.status = 'Completed' THEN ra.total_square_footage ELSE 0 END
                ), 0) AS total_installed_sqft
            FROM flooring_products fp
            LEFT JOIN room_areas ra ON fp.product_id = ra.product_id
            LEFT JOIN quotes q ON ra.request_id = q.request_id AND q.status = 'Accepted'
            LEFT JOIN orders o ON q.quote_id = o.quote_id
            GROUP BY fp.product_id, fp.product_name, fp.category
            ORDER BY total_installed_sqft DESC, fp.product_name ASC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 7. Material Cost Analysis (completed projects where actual material exceeded estimated by >= 10%)
router.get('/dashboard/material-cost-analysis', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                o.order_id,
                GROUP_CONCAT(DISTINCT fp.product_name SEPARATOR ', ') AS product,
                mat.estimated_quantity,
                o.actual_material_quantity_used AS actual_quantity_used,
                ROUND(((o.actual_material_quantity_used - mat.estimated_quantity) / mat.estimated_quantity) * 100, 2) AS percentage_difference,
                ROUND((o.actual_material_quantity_used - mat.estimated_quantity) * mat.avg_unit_price, 2) AS additional_material_cost
            FROM orders o
            JOIN clients c ON o.client_id = c.client_id
            JOIN quotes q ON o.quote_id = q.quote_id
            JOIN (
                SELECT
                    quote_id,
                    SUM(quantity) AS estimated_quantity,
                    AVG(unit_price) AS avg_unit_price
                FROM quote_items
                WHERE item_type = 'material'
                GROUP BY quote_id
            ) mat ON q.quote_id = mat.quote_id
            LEFT JOIN room_areas ra ON q.request_id = ra.request_id
            LEFT JOIN flooring_products fp ON ra.product_id = fp.product_id
            WHERE o.status = 'Completed'
              AND o.actual_material_quantity_used IS NOT NULL
              AND mat.estimated_quantity > 0
              AND o.actual_material_quantity_used >= mat.estimated_quantity * 1.10
            GROUP BY o.order_id, c.first_name, c.last_name, mat.estimated_quantity,
                     o.actual_material_quantity_used, mat.avg_unit_price
            ORDER BY percentage_difference DESC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 8. Overdue Bills (unpaid bills outstanding > 7 days)
router.get('/dashboard/overdue-bills', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                b.bill_id AS bill_number,
                DATE(b.billing_date) AS bill_date,
                b.total_billed_amount AS amount_due,
                DATEDIFF(NOW(), b.billing_date) AS days_outstanding
            FROM bills b
            JOIN orders o ON b.order_id = o.order_id
            JOIN clients c ON o.client_id = c.client_id
            WHERE b.status <> 'Paid'
              AND TIMESTAMPDIFF(DAY, b.billing_date, NOW()) > 7
            ORDER BY days_outstanding DESC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 9. Problem Customers (>= 2 overdue bills AND never paid an overdue bill within 7 days after it became overdue)
router.get('/dashboard/problem-customers', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                c.client_id,
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                c.email,
                COUNT(b.bill_id) AS overdue_bill_count
            FROM clients c
            JOIN orders o ON c.client_id = o.client_id
            JOIN bills b ON o.order_id = b.order_id
            LEFT JOIN payments p ON b.bill_id = p.bill_id AND p.status = 'Success'
            WHERE (
                (p.payment_id IS NOT NULL AND TIMESTAMPDIFF(DAY, b.billing_date, p.payment_date) > 7)
                OR (p.payment_id IS NULL AND TIMESTAMPDIFF(DAY, b.billing_date, NOW()) > 7)
            )
            GROUP BY c.client_id, c.first_name, c.last_name, c.email
            HAVING COUNT(b.bill_id) >= 2
               AND SUM(
                   CASE
                       WHEN p.payment_id IS NOT NULL AND TIMESTAMPDIFF(DAY, b.billing_date, p.payment_date) <= 14 THEN 1
                       ELSE 0
                   END
               ) = 0
            ORDER BY overdue_bill_count DESC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 10. Excellent Customers (at least 1 paid bill, and every bill paid within 24 hours of billing_date)
router.get('/dashboard/excellent-customers', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT
                c.client_id,
                CONCAT(c.first_name, ' ', c.last_name) AS client_name,
                COUNT(b.bill_id) AS number_of_bills,
                SUM(p.amount_paid) AS total_amount_paid,
                ROUND(AVG(TIMESTAMPDIFF(MINUTE, b.billing_date, p.payment_date)) / 60, 2) AS avg_payment_hours
            FROM clients c
            JOIN orders o ON c.client_id = o.client_id
            JOIN bills b ON o.order_id = b.order_id
            LEFT JOIN payments p ON b.bill_id = p.bill_id AND p.status = 'Success'
            GROUP BY c.client_id, c.first_name, c.last_name
            HAVING COUNT(b.bill_id) >= 1
               AND COUNT(b.bill_id) = COUNT(p.payment_id)
               AND MAX(TIMESTAMPDIFF(SECOND, b.billing_date, p.payment_date)) <= 86400
            ORDER BY avg_payment_hours ASC
        `);
        res.json({ success: true, data: rows });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Mark an order as Completed and record actual material quantity used
router.post('/orders/:id/complete', async (req, res) => {
    const orderId = req.params.id;
    const { project_completion_date, actual_material_quantity_used, completion_notes } = req.body;
    try {
        const [result] = await db.query(
            `UPDATE orders
             SET status = 'Completed',
                 project_completion_date = COALESCE(?, CURDATE()),
                 actual_material_quantity_used = ?,
                 completion_notes = ?
             WHERE order_id = ?`,
            [project_completion_date || null, actual_material_quantity_used, completion_notes || null, orderId]
        );
        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }
        res.json({ success: true, message: 'Order marked as Completed' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;
