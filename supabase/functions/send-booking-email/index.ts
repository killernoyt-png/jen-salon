import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.10";

const corsHeaders = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
	"Access-Control-Allow-Methods": "POST, OPTIONS",
};

const VALID_EVENTS = new Set([
	"booking_received",
	"pending",
	"approved",
	"completed",
	"cancelled_by_admin",
	"cancelled_by_client",
	"payment_paid",
	"payment_reminder",
	"custom_update",
]);

const ADMIN_EVENTS = new Set([
	"pending",
	"approved",
	"completed",
	"cancelled_by_admin",
	"payment_paid",
	"payment_reminder",
	"custom_update",
]);

function jsonResponse(status: number, body: Record<string, unknown>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			...corsHeaders,
			"Content-Type": "application/json",
		},
	});
}

function escapeHtml(value: unknown): string {
	return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#39;",
	}[ch] || ch));
}

function formatPhp(amount: unknown): string {
	const num = Number(amount || 0);
	return `₱${num.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatAppointmentLabel(appointmentAt: string): string {
	const iso = String(appointmentAt || "").replace(" ", "T");
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return String(appointmentAt || "");
	return date.toLocaleString("en-US", {
		weekday: "short",
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
		hour12: true,
	});
}

function paymentMethodLabel(method: string): string {
	return method === "gcash" ? "GCash (09750393405)" : "Cash at Salon";
}

function buildEmailContent(
	eventType: string,
	booking: {
		id: number;
		client_name: string;
		client_email: string;
		service_name: string;
		stylist_name: string;
		appointment_at: string;
		quoted_amount: number;
		paid_amount: number | null;
		status: string;
		payment_status: string;
		payment_method: string;
		status_note: string;
	},
	note: string,
): { subject: string; text: string; html: string } {
	const apptLabel = formatAppointmentLabel(booking.appointment_at);
	const methodLabel = paymentMethodLabel(booking.payment_method);
	const effectiveAmount = booking.paid_amount !== null && booking.paid_amount !== undefined
		? booking.paid_amount
		: booking.quoted_amount;
	const amountLabel = formatPhp(effectiveAmount);
	const cleanNote = String(note || booking.status_note || "").trim();
	const salonAddress = "General Siongco St., Corner Valdez St., Kalawag 2, Isulan, Sultan Kudarat";
	const salonPhone = "09750393405";

	let subject = `Jen's Salon · Booking #${booking.id} Update`;
	let heading = "Booking Update";
	let intro = "";
	let highlight = "";

	if (eventType === "booking_received") {
		subject = `Jen's Salon · Appointment Request #${booking.id} Received`;
		heading = "Appointment Request Received";
		intro = `Hi ${booking.client_name}, we received your appointment request and it is currently awaiting administrator approval.`;
		highlight = booking.payment_method === "gcash"
			? `Selected payment method: GCash (${salonPhone}). Please wait for approval before sending payment.`
			: "Selected payment method: Cash at Salon after your visit.";
	} else if (eventType === "pending") {
		subject = `Jen's Salon · Booking #${booking.id} Status: Pending Review`;
		heading = "Appointment Status: Pending Review";
		intro = `Hi ${booking.client_name}, your appointment #${booking.id} at Jen's Salon is currently set to PENDING review.`;
		highlight = `We will notify you again once our admin confirms your schedule or if any adjustments are needed. Contact ${salonPhone} for questions.`;
	} else if (eventType === "approved") {
		subject = `Jen's Salon · Booking #${booking.id} Approved & Confirmed`;
		heading = "Your Appointment Is Approved!";
		intro = `Hi ${booking.client_name}, great news—your appointment at Jen's Salon has been approved and confirmed by our admin.`;
		highlight = booking.payment_method === "gcash"
			? `Payment method: GCash — send to ${salonPhone} (Jen's Salon) or confirm your final total with your stylist.`
			: "Payment method: Cash at Salon. We look forward to welcoming you!";
	} else if (eventType === "completed") {
		subject = `Jen's Salon · Booking #${booking.id} Completed — Thank You!`;
		heading = "Appointment Completed — Thank You!";
		intro = `Hi ${booking.client_name}, thank you for visiting Jen's Salon! Your appointment #${booking.id} has been marked COMPLETED.`;
		highlight = booking.payment_status === "paid"
			? `Total settled: ${amountLabel} via ${methodLabel}. We hope to see you again soon!`
			: `Total amount: ${amountLabel} (${booking.payment_status.toUpperCase()} · ${methodLabel}).`;
	} else if (eventType === "cancelled_by_admin") {
		subject = `Jen's Salon · Booking #${booking.id} Cancelled (Payment & Schedule Notice)`;
		heading = "Appointment Cancelled by Salon Admin";
		intro = `Hi ${booking.client_name}, your appointment request #${booking.id} has been cancelled by Jen's Salon.`;
		if (booking.payment_status === "paid") {
			highlight = `Payment notice: A payment of ${amountLabel} (${methodLabel}) was recorded for this booking. Please contact Jen's Salon at ${salonPhone} for your refund or rebooking credit.`;
		} else {
			highlight = `Payment notice: No payment has been collected for this booking (${amountLabel} unpaid). You will not be charged, and you may book another available slot anytime.`;
		}
	} else if (eventType === "cancelled_by_client") {
		subject = `Jen's Salon · Booking #${booking.id} Cancellation Confirmed`;
		heading = "Booking Cancellation Confirmed";
		intro = `Hi ${booking.client_name}, your cancellation for Booking #${booking.id} has been confirmed and your time slot has been released.`;
		highlight = booking.payment_status === "paid"
			? `Payment notice: ${amountLabel} was marked paid. Please reach out to ${salonPhone} to arrange a refund or reschedule.`
			: "Payment notice: This booking is unpaid, so no charges apply.";
	} else if (eventType === "payment_paid") {
		subject = `Jen's Salon · Payment Receipt for Booking #${booking.id} (${amountLabel})`;
		heading = "Payment Received — Thank You!";
		intro = `Hi ${booking.client_name}, this is your official payment notification confirming we received ${amountLabel} for Booking #${booking.id}.`;
		highlight = `Paid: ${amountLabel} via ${methodLabel}. Status: ${booking.status.toUpperCase()}.`;
	} else if (eventType === "payment_reminder") {
		subject = `Jen's Salon · Payment Notification for Booking #${booking.id} (${amountLabel})`;
		heading = "Payment Notification";
		intro = `Hi ${booking.client_name}, here is your payment notification for Booking #${booking.id} at Jen's Salon.`;
		highlight = booking.payment_status === "paid"
			? `Payment status: PAID (${amountLabel} via ${methodLabel}).`
			: booking.payment_method === "gcash"
				? `Amount due: ${amountLabel}. Please send via GCash to ${salonPhone} (Jen's Salon) or confirm with your stylist.`
				: `Amount due: ${amountLabel} (Cash at Salon upon your visit).`;
	} else {
		subject = `Jen's Salon · Update on Your Booking #${booking.id}`;
		heading = "Update on Your Booking";
		intro = `Hi ${booking.client_name}, here is an update from Jen's Salon regarding your Booking #${booking.id}.`;
		highlight = `Current status: ${booking.status.toUpperCase()} · Payment: ${booking.payment_status.toUpperCase()} (${amountLabel}).`;
	}

	const textLines = [
		`Jen's Salon — ${heading}`,
		"",
		intro,
		"",
		`Booking ID: #${booking.id}`,
		`Service: ${booking.service_name}`,
		`Stylist: ${booking.stylist_name}`,
		`Schedule: ${apptLabel}`,
		`Quoted / Amount: ${amountLabel}`,
		`Payment Status: ${booking.payment_status.toUpperCase()} (${methodLabel})`,
		`Booking Status: ${booking.status.toUpperCase()}`,
		...(cleanNote ? [`Admin Note / Reason: ${cleanNote}`] : []),
		"",
		highlight,
		"",
		`Jen's Salon · ${salonAddress} · ${salonPhone}`,
	];

	const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#f5ede8;font-family:Arial,Helvetica,sans-serif;color:#211e1c;">
  <div style="max-width:560px;margin:0 auto;background:#fffdfa;border:1px solid #e6d7d2;border-top:4px solid #865260;border-radius:14px;overflow:hidden;">
    <div style="padding:22px 24px 14px;background:#faf3ee;border-bottom:1px solid #eee1dc;">
      <p style="margin:0 0 4px;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#865260;font-weight:700;">Jen's Salon</p>
      <h1 style="margin:0;font-family:Georgia,serif;font-size:22px;color:#4f2834;">${escapeHtml(heading)}</h1>
    </div>
    <div style="padding:20px 24px;font-size:14px;line-height:1.6;">
      <p style="margin:0 0 14px;">${escapeHtml(intro)}</p>
      <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13px;">
        <tr><td style="padding:7px 0;color:#77716e;border-bottom:1px solid #f0e6e1;">Booking ID</td><td style="padding:7px 0;font-weight:700;text-align:right;border-bottom:1px solid #f0e6e1;">#${booking.id}</td></tr>
        <tr><td style="padding:7px 0;color:#77716e;border-bottom:1px solid #f0e6e1;">Service</td><td style="padding:7px 0;font-weight:700;text-align:right;border-bottom:1px solid #f0e6e1;">${escapeHtml(booking.service_name)}</td></tr>
        <tr><td style="padding:7px 0;color:#77716e;border-bottom:1px solid #f0e6e1;">Stylist</td><td style="padding:7px 0;font-weight:700;text-align:right;border-bottom:1px solid #f0e6e1;">${escapeHtml(booking.stylist_name)}</td></tr>
        <tr><td style="padding:7px 0;color:#77716e;border-bottom:1px solid #f0e6e1;">Schedule</td><td style="padding:7px 0;font-weight:700;text-align:right;border-bottom:1px solid #f0e6e1;">${escapeHtml(apptLabel)}</td></tr>
        <tr><td style="padding:7px 0;color:#77716e;border-bottom:1px solid #f0e6e1;">Amount</td><td style="padding:7px 0;font-weight:700;text-align:right;border-bottom:1px solid #f0e6e1;">${escapeHtml(amountLabel)}</td></tr>
        <tr><td style="padding:7px 0;color:#77716e;border-bottom:1px solid #f0e6e1;">Payment</td><td style="padding:7px 0;font-weight:700;text-align:right;border-bottom:1px solid #f0e6e1;">${escapeHtml(booking.payment_status.toUpperCase())} · ${escapeHtml(methodLabel)}</td></tr>
        <tr><td style="padding:7px 0;color:#77716e;">Status</td><td style="padding:7px 0;font-weight:700;text-align:right;">${escapeHtml(booking.status.toUpperCase())}</td></tr>
      </table>
      ${cleanNote ? `<div style="margin:12px 0;padding:11px 13px;background:#faf0ea;border-left:3px solid #865260;border-radius:6px;font-size:13px;"><strong>Note / Reason:</strong> ${escapeHtml(cleanNote)}</div>` : ""}
      <div style="margin:14px 0 0;padding:12px 14px;background:#f4e9e6;border-radius:8px;color:#4f2834;font-size:13px;">
        ${escapeHtml(highlight)}
      </div>
    </div>
    <div style="padding:14px 24px;background:#f6ece7;font-size:12px;color:#6f6460;text-align:center;">
      Jen's Salon · ${escapeHtml(salonAddress)} · ${escapeHtml(salonPhone)}
    </div>
  </div>
</body>
</html>`;

	return { subject, text: textLines.join("\n"), html };
}

async function saveNotificationResult(
	supabase: ReturnType<typeof createClient>,
	opts: {
		notificationId: number;
		bookingId: number;
		recipientEmail: string;
		eventType: string;
		subject: string;
		messageBody: string;
		deliveryStatus: "sent" | "failed" | "not_configured";
		errorMessage?: string;
		sentAt?: string | null;
	},
): Promise<void> {
	const patch = {
		recipient_email: opts.recipientEmail,
		event_type: opts.eventType,
		subject: opts.subject,
		message_body: opts.messageBody,
		delivery_status: opts.deliveryStatus,
		error_message: opts.errorMessage || "",
		sent_at: opts.sentAt ?? null,
	};

	if (Number.isInteger(opts.notificationId) && opts.notificationId > 0) {
		const { data } = await supabase
			.from("booking_notifications")
			.update(patch)
			.eq("id", opts.notificationId)
			.eq("booking_id", opts.bookingId)
			.select("id");
		if (data && data.length > 0) return;
	}

	await supabase.from("booking_notifications").insert({
		booking_id: opts.bookingId,
		is_read: false,
		...patch,
	});
}

Deno.serve(async (req: Request) => {
	if (req.method === "OPTIONS") {
		return new Response("ok", { headers: corsHeaders });
	}
	if (req.method !== "POST") {
		return jsonResponse(405, { error: "Method not allowed." });
	}

	let payload: Record<string, unknown>;
	try {
		payload = await req.json();
	} catch {
		return jsonResponse(400, { error: "A valid JSON body is required." });
	}

	const bookingId = Number(payload.booking_id || 0);
	const notificationId = Number(payload.notification_id || 0);
	const eventType = String(payload.event_type || "").trim();
	const adminToken = String(payload.admin_token || "").trim();
	const clientToken = String(payload.client_token || "").trim();
	const note = String(payload.note || "").trim().slice(0, 300);

	if (!Number.isInteger(bookingId) || bookingId <= 0) {
		return jsonResponse(422, { error: "Valid booking_id is required." });
	}
	if (!VALID_EVENTS.has(eventType)) {
		return jsonResponse(422, { error: "Unsupported email event_type." });
	}

	const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
	const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
	if (!supabaseUrl || !serviceRoleKey) {
		return jsonResponse(500, { error: "Supabase service credentials are unavailable." });
	}

	const supabase = createClient(supabaseUrl, serviceRoleKey, {
		auth: { persistSession: false, autoRefreshToken: false },
	});

	let authorizedClientAccountId: number | null = null;
	let authorizedClientEmail = "";

	if (ADMIN_EVENTS.has(eventType)) {
		if (!adminToken) {
			return jsonResponse(401, { error: "Administrator session is required." });
		}
		const { data: sessionRow } = await supabase
			.from("admin_sessions")
			.select("admin_id, expires_at")
			.eq("token", adminToken)
			.gt("expires_at", new Date().toISOString())
			.maybeSingle();

		if (!sessionRow) {
			return jsonResponse(401, { error: "Administrator session is invalid or expired." });
		}
	} else if (eventType === "cancelled_by_client") {
		if (!clientToken) {
			return jsonResponse(401, { error: "Client session is required." });
		}
		const { data: cSession } = await supabase
			.from("client_sessions")
			.select("account_id, expires_at")
			.eq("token", clientToken)
			.gt("expires_at", new Date().toISOString())
			.maybeSingle();

		if (!cSession) {
			return jsonResponse(401, { error: "Client session is invalid or expired." });
		}
		const { data: cAccount } = await supabase
			.from("client_accounts")
			.select("id, email, is_active, is_deleted")
			.eq("id", cSession.account_id)
			.eq("is_active", true)
			.eq("is_deleted", false)
			.maybeSingle();

		if (!cAccount) {
			return jsonResponse(401, { error: "Client account not found." });
		}
		authorizedClientAccountId = Number(cAccount.id);
		authorizedClientEmail = String(cAccount.email || "").toLowerCase();
	}

	const { data: bookingRow, error: bookingError } = await supabase
		.from("bookings")
		.select(`
			id,
			client_name,
			client_email,
			client_account_id,
			appointment_at,
			quoted_amount,
			paid_amount,
			status,
			payment_status,
			payment_method,
			status_note,
			created_at,
			is_deleted,
			services(name),
			stylists(name)
		`)
		.eq("id", bookingId)
		.eq("is_deleted", false)
		.maybeSingle();

	if (bookingError || !bookingRow) {
		return jsonResponse(404, { error: "Booking not found." });
	}

	if (eventType === "cancelled_by_client") {
		const bookingEmail = String(bookingRow.client_email || "").toLowerCase();
		const ownsById = bookingRow.client_account_id !== null && Number(bookingRow.client_account_id) === authorizedClientAccountId;
		const ownsByEmail = bookingEmail !== "" && bookingEmail === authorizedClientEmail;
		if (!ownsById && !ownsByEmail) {
			return jsonResponse(403, { error: "Not authorized for this booking." });
		}
	}

	if (eventType === "booking_received") {
		const createdAtMs = new Date(String(bookingRow.created_at || "")).getTime();
		if (Number.isNaN(createdAtMs) || Date.now() - createdAtMs > 10 * 60 * 1000) {
			return jsonResponse(403, { error: "Initial receipt window expired." });
		}
		const { data: prior } = await supabase
			.from("booking_notifications")
			.select("id")
			.eq("booking_id", bookingId)
			.eq("event_type", "booking_received")
			.limit(1);
		if (prior && prior.length > 0) {
			return jsonResponse(200, { ok: true, skipped: true, delivery_status: "sent", message: "Receipt already processed." });
		}
	}

	const recipientEmail = String(bookingRow.client_email || "").trim().toLowerCase();
	if (!recipientEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipientEmail)) {
		return jsonResponse(200, {
			ok: false,
			skipped: true,
			delivery_status: "failed",
			message: "Client portal notified, but booking has no valid email address.",
		});
	}

	const serviceObj = Array.isArray(bookingRow.services) ? bookingRow.services[0] : bookingRow.services;
	const stylistObj = Array.isArray(bookingRow.stylists) ? bookingRow.stylists[0] : bookingRow.stylists;

	const emailContent = buildEmailContent(
		eventType,
		{
			id: Number(bookingRow.id),
			client_name: String(bookingRow.client_name || "Client"),
			client_email: recipientEmail,
			service_name: String((serviceObj as { name?: string } | null)?.name || "Salon Service"),
			stylist_name: String((stylistObj as { name?: string } | null)?.name || "Salon Stylist"),
			appointment_at: String(bookingRow.appointment_at || ""),
			quoted_amount: Number(bookingRow.quoted_amount || 0),
			paid_amount: bookingRow.paid_amount === null ? null : Number(bookingRow.paid_amount),
			status: String(bookingRow.status || "pending"),
			payment_status: String(bookingRow.payment_status || "unpaid"),
			payment_method: String(bookingRow.payment_method || "cash"),
			status_note: String(bookingRow.status_note || ""),
		},
		note,
	);

	const gmailUser = String(Deno.env.get("GMAIL_USER") || "").trim();
	const gmailPass = String(Deno.env.get("GMAIL_APP_PASSWORD") || "").trim();

	if (!gmailUser || !gmailPass) {
		await saveNotificationResult(supabase, {
			notificationId,
			bookingId,
			recipientEmail,
			eventType,
			subject: emailContent.subject,
			messageBody: emailContent.text,
			deliveryStatus: "not_configured",
			errorMessage: "Configure GMAIL_USER and GMAIL_APP_PASSWORD in Supabase Edge Function secrets.",
		});

		return jsonResponse(200, {
			ok: false,
			configured: false,
			delivery_status: "not_configured",
			message: "Client portal notified. Set GMAIL_USER and GMAIL_APP_PASSWORD secrets in Supabase to also send emails.",
		});
	}

	try {
		const transporter = nodemailer.createTransport({
			host: "smtp.gmail.com",
			port: 465,
			secure: true,
			auth: {
				user: gmailUser,
				pass: gmailPass,
			},
		});

		const info = await transporter.sendMail({
			from: `"Jen's Salon" <${gmailUser}>`,
			to: recipientEmail,
			subject: emailContent.subject,
			text: emailContent.text,
			html: emailContent.html,
		});

		await saveNotificationResult(supabase, {
			notificationId,
			bookingId,
			recipientEmail,
			eventType,
			subject: emailContent.subject,
			messageBody: emailContent.text,
			deliveryStatus: "sent",
			sentAt: new Date().toISOString(),
		});

		return jsonResponse(200, {
			ok: true,
			configured: true,
			delivery_status: "sent",
			message_id: info.messageId,
			message: `Client portal notified & email sent to ${recipientEmail}.`,
		});
	} catch (error) {
		const errMsg = error instanceof Error ? error.message : String(error);
		await saveNotificationResult(supabase, {
			notificationId,
			bookingId,
			recipientEmail,
			eventType,
			subject: emailContent.subject,
			messageBody: emailContent.text,
			deliveryStatus: "failed",
			errorMessage: errMsg.slice(0, 500),
		});

		return jsonResponse(200, {
			ok: false,
			configured: true,
			delivery_status: "failed",
			message: `Client portal notified, but email failed (${errMsg}).`,
		});
	}
});
