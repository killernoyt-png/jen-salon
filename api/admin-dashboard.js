(() => {
	'use strict';

	const apiBase = ((window.SALON_CONFIG && window.SALON_CONFIG.apiBase) || 'api/index.php').replace(/\/+$/, '');
	const supabaseKey = (window.SALON_CONFIG && window.SALON_CONFIG.supabaseKey) || '';
	const apiIsSupabaseRpc = /\/rest\/v1\/rpc\//i.test(apiBase);
	const emailFunctionUrl = (window.SALON_CONFIG && window.SALON_CONFIG.emailFunctionUrl)
		|| (apiIsSupabaseRpc ? apiBase.replace(/\/rest\/v1\/rpc\/.*$/i, '/functions/v1/send-booking-email') : '');
	const ADMIN_TOKEN_KEY = 'jen_salon_admin_token';
	const apiCrossOrigin = /^https?:\/\//i.test(apiBase);
	const assetBase = apiCrossOrigin && !apiIsSupabaseRpc ? apiBase.replace(/api\/index\.php$/i, '') : '';
	const apiUrl = (route) => `${apiBase}?route=${encodeURIComponent(route)}`;
	const assetUrl = (url) => (/^(https?:|data:)/i.test(String(url || '')) ? String(url) : `${assetBase}${url}`);
	let mustChangePassword = false;
	const loginView = document.querySelector('#admin-login-view');
	const dashboardView = document.querySelector('#admin-dashboard-view');
	const loginForm = document.querySelector('#admin-login-form');
	const loginMessage = document.querySelector('#admin-login-message');
	const passwordForm = document.querySelector('#admin-password-form');
	let csrfToken = '';
	let refreshTimer;
	let clockTimer;
	let refreshing = false;
	let reportData = null;
	let pendingImportId = null;
	let latestScannedUid = '';
	let rfidPollTimer = null;
	let rfidPollInFlight = false;
	let rfidEditInProgress = false;
	let rfidDataEpoch = 0;
	let lastRfidClientsSignature = '';
	let lastRfidScansSignature = '';
	const rfidSavingIds = new Set();
	const hasDirtyRfidInputs = (clientsBody) => Boolean(clientsBody && clientsBody.querySelector('input[data-dirty="1"]'));
	let bookingsPollTimer = null;
	let lastBookingsSignature = '';
	const savingBookings = new Set();
	const bookingDebounceTimers = new Map();
	const bookingChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('jen-salon-bookings') : null;
	const philippinesTimeZone = 'Asia/Manila';
	let staticAdminMode = false;
	const STATIC_DB_KEY = 'jen_salon_static_db_v1';
	const STATIC_AUTH_KEY = 'jen_salon_static_admin_auth';
	const ADMIN_TAB_KEY = 'jen_salon_admin_tab';
	const ADMIN_TABS = ['overview', 'bookings', 'slots', 'gallery', 'clients', 'reports', 'inventory', 'rfid', 'password'];
	let activeAdminTab = 'overview';

	function setAdminTab(tabName) {
		const requestedTab = ADMIN_TABS.includes(tabName) ? tabName : 'overview';
		const nextTab = mustChangePassword ? 'password' : requestedTab;
		activeAdminTab = nextTab;
		window.sessionStorage.setItem(ADMIN_TAB_KEY, nextTab);
		document.querySelectorAll('.admin-tab[data-admin-tab]').forEach((tab) => {
			const isActive = tab.dataset.adminTab === nextTab;
			tab.classList.toggle('active', isActive);
			tab.setAttribute('aria-selected', String(isActive));
		});
		document.querySelectorAll('.admin-panel[data-admin-panel]').forEach((panel) => {
			const shouldShow = panel.dataset.adminPanel === nextTab;
			panel.hidden = !shouldShow;
			if (shouldShow) {
				void panel.offsetWidth;
			}
		});
		if (nextTab === 'password') {
			document.querySelector('#admin-current-password')?.focus();
		} else if (nextTab === 'bookings') {
			refreshBookingsLive(true);
		} else if (nextTab === 'slots') {
			loadSlotsPanel(true);
		} else if (nextTab === 'rfid') {
			loadRfidPanel();
		}
	}

	function loadStaticDb() {
		let db = null;
		try {
			db = JSON.parse(window.localStorage.getItem(STATIC_DB_KEY) || 'null');
		} catch {
			db = null;
		}
		if (!db || typeof db !== 'object') db = {};
		if (typeof db.adminPassword !== 'string' || !db.adminPassword) db.adminPassword = '1234';
		if (!Array.isArray(db.bookings)) db.bookings = [];
		if (!Array.isArray(db.products)) db.products = [];
		const demoSkus = new Set(['DEMO-SHAMPOO', 'DEMO-CONDITIONER', 'DEMO-DEVELOPER']);
		const cleanedProducts = db.products.filter((item) => !demoSkus.has(String(item?.sku || '').toUpperCase()));
		if (cleanedProducts.length !== db.products.length) {
			db.products = cleanedProducts;
			saveStaticDb(db);
		}
		if (!Array.isArray(db.clients)) db.clients = [];
		if (!Array.isArray(db.scans)) db.scans = [];
		if (!Array.isArray(db.reports)) db.reports = [];
		if (!Array.isArray(db.galleryItems)) db.galleryItems = [];
		if (!Array.isArray(db.clientAccounts)) db.clientAccounts = [];
		if (!Array.isArray(db.bookingSlots)) db.bookingSlots = [];
		if (!Array.isArray(db.bookingNotifications)) db.bookingNotifications = [];
		if (!db.nextBookingId) db.nextBookingId = db.bookings.reduce((m, b) => Math.max(m, Number(b.id || 0)), 0) + 1;
		if (!db.nextProductId) db.nextProductId = db.products.reduce((m, p) => Math.max(m, Number(p.id || 0)), 0) + 1;
		if (!db.nextClientId) db.nextClientId = db.clients.reduce((m, c) => Math.max(m, Number(c.id || 0)), 0) + 1;
		if (!db.nextGalleryId) db.nextGalleryId = db.galleryItems.reduce((m, g) => Math.max(m, Number(g.id || 0)), 0) + 1;
		if (!db.nextClientAccountId) db.nextClientAccountId = db.clientAccounts.reduce((m, c) => Math.max(m, Number(c.id || 0)), 0) + 1;
		return db;
	}

	async function hashClientPasswordStatic(password, salt) {
		const bytes = new TextEncoder().encode(`${salt}:${password}`);
		if (window.crypto?.subtle?.digest) {
			const buf = await window.crypto.subtle.digest('SHA-256', bytes);
			return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
		}
		let acc = 2166136261;
		for (let i = 0; i < bytes.length; i += 1) {
			acc ^= bytes[i];
			acc = Math.imul(acc, 16777619);
		}
		return `fnv_${(acc >>> 0).toString(16)}`;
	}

	function fileToCompactDataUrl(file) {
		return new Promise((resolve, reject) => {
			if (!(file instanceof File)) {
				reject(new Error('Choose a valid image file.'));
				return;
			}
			const reader = new FileReader();
			reader.onerror = () => reject(new Error('Could not read the selected image file.'));
			reader.onload = () => {
				const rawUrl = String(reader.result || '');
				const img = new Image();
				img.onload = () => {
					try {
						const maxDim = 960;
						const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
						const w = Math.max(1, Math.round((img.width || 1) * scale));
						const h = Math.max(1, Math.round((img.height || 1) * scale));
						const canvas = document.createElement('canvas');
						canvas.width = w;
						canvas.height = h;
						const ctx = canvas.getContext('2d');
						if (!ctx) {
							resolve(rawUrl);
							return;
						}
						ctx.drawImage(img, 0, 0, w, h);
						resolve(canvas.toDataURL('image/jpeg', 0.8));
					} catch {
						resolve(rawUrl);
					}
				};
				img.onerror = () => reject(new Error('The selected file is not a supported image.'));
				img.src = rawUrl;
			};
			reader.readAsDataURL(file);
		});
	}

	function saveStaticDb(db) {
		window.localStorage.setItem(STATIC_DB_KEY, JSON.stringify(db));
	}

	function localDateKey(date = new Date()) {
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
	}

	function staticSummary(bookings) {
		const todayKey = localDateKey();
		const monthPrefix = todayKey.slice(0, 7);
		let bookingsToday = 0;
		let pendingBookings = 0;
		let incomeToday = 0;
		let incomeMonth = 0;
		bookings.forEach((b) => {
			const status = b.status || 'pending';
			if (status === 'pending') pendingBookings += 1;
			if (status !== 'cancelled' && String(b.appointment_at || '').slice(0, 10) === todayKey) {
				bookingsToday += 1;
			}
			if (status !== 'cancelled' && b.payment_status === 'paid' && b.paid_amount !== null) {
				const paidKey = String(b.paid_at || b.appointment_at || '').slice(0, 10);
				const amt = Number(b.paid_amount || 0);
				if (paidKey === todayKey) incomeToday += amt;
				if (paidKey.slice(0, 7) === monthPrefix) incomeMonth += amt;
			}
		});
		return {
			income_today: incomeToday,
			income_month: incomeMonth,
			bookings_today: bookingsToday,
			pending_bookings: pendingBookings
		};
	}

	async function staticApiRequest(route, options = {}) {
		const db = loadStaticDb();
		let body = {};
		if (options.body && !(options.body instanceof FormData)) {
			try { body = JSON.parse(options.body); } catch { body = {}; }
		}
		const requireStaticAdmin = () => {
			if (window.sessionStorage.getItem(STATIC_AUTH_KEY) !== '1') {
				throw new Error('Please sign in as an administrator.');
			}
		};

		if (route === 'admin/session') {
			return {
				authenticated: window.sessionStorage.getItem(STATIC_AUTH_KEY) === '1',
				csrf_token: 'static-preview-token'
			};
		}
		if (route === 'admin/login') {
			if (String(body.username || '').trim() !== 'admin' || String(body.password || '') !== db.adminPassword) {
				throw new Error('Invalid username or password.');
			}
			window.sessionStorage.setItem(STATIC_AUTH_KEY, '1');
			return { authenticated: true, csrf_token: 'static-preview-token' };
		}
		if (route === 'admin/logout') {
			window.sessionStorage.removeItem(STATIC_AUTH_KEY);
			return { authenticated: false };
		}

		requireStaticAdmin();

		if (route === 'admin/summary') {
			return staticSummary(db.bookings);
		}
		if (route === 'admin/bookings') {
			return { bookings: [...db.bookings].sort((a, b) => Number(b.id) - Number(a.id)) };
		}
		if (route === 'admin/bookings/update') {
			const booking = db.bookings.find((item) => Number(item.id) === Number(body.id));
			if (!booking) throw new Error('Booking not found.');
			if (!['pending', 'confirmed', 'completed', 'cancelled'].includes(body.status)) {
				throw new Error('Booking update is invalid.');
			}
			if (!['unpaid', 'paid'].includes(body.payment_status)) {
				throw new Error('Booking update is invalid.');
			}
			const prevStatus = booking.status || 'pending';
			const prevPayment = booking.payment_status || 'unpaid';
			booking.status = body.status;
			booking.payment_status = body.payment_status;
			if (Object.prototype.hasOwnProperty.call(body, 'status_note')) {
				booking.status_note = String(body.status_note || '').trim().slice(0, 300);
			}
			if (Object.prototype.hasOwnProperty.call(body, 'client_email')) {
				const nextEmail = String(body.client_email || '').trim().toLowerCase();
				if (nextEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
					throw new Error('Enter a valid client email address.');
				}
				if (nextEmail) booking.client_email = nextEmail;
			}
			if (body.status === 'confirmed' && !booking.approved_at) {
				booking.approved_at = new Date().toISOString();
			}
			if (body.status === 'cancelled') {
				if (!booking.cancelled_by) booking.cancelled_by = 'admin';
				if (!booking.cancelled_at) booking.cancelled_at = new Date().toISOString();
			} else {
				booking.cancelled_by = null;
				booking.cancelled_at = null;
			}
			if (body.payment_status === 'paid') {
				const amt = Number(body.paid_amount);
				if (!Number.isFinite(amt) || amt < 0 || amt > 10000000) {
					throw new Error('Enter a valid collected amount.');
				}
				booking.paid_amount = Number(amt.toFixed(2));
				if (!booking.paid_at) booking.paid_at = localDateKey();
			} else {
				booking.paid_amount = null;
				booking.paid_at = null;
			}
			saveStaticDb(db);
			return {
				ok: true,
				booking_id: booking.id,
				status: booking.status,
				payment_status: booking.payment_status,
				client_email: booking.client_email || '',
				status_changed: prevStatus !== booking.status,
				payment_changed: prevPayment !== booking.payment_status
			};
		}
		if (route === 'admin/bookings/notify') {
			const booking = db.bookings.find((item) => Number(item.id) === Number(body.booking_id));
			if (!booking) throw new Error('Booking not found.');
			const eventType = String(body.event_type || 'custom_update');
			const note = String(body.note || booking.status_note || '').trim().slice(0, 300);
			const nextNotifId = db.bookingNotifications.reduce((m, n) => Math.max(m, Number(n.id || 0)), 0) + 1;
			const subject = `Jen's Salon · Booking #${booking.id} (${eventType.replace(/_/g, ' ')})`;
			const messageBody = `Booking #${booking.id} (${booking.service_name}) update: ${eventType.replace(/_/g, ' ')}.${note ? ` Note: ${note}` : ''}`;
			const entry = {
				id: nextNotifId,
				booking_id: Number(booking.id),
				recipient_email: String(booking.client_email || '').toLowerCase(),
				event_type: eventType,
				subject,
				message_body: messageBody,
				delivery_status: 'pending',
				is_read: false,
				service_name: booking.service_name,
				stylist_name: booking.stylist_name,
				appointment_at: booking.appointment_at,
				booking_status: booking.status,
				payment_status: booking.payment_status,
				created_at: new Date().toISOString()
			};
			db.bookingNotifications.unshift(entry);
			booking.last_notification = { event_type: eventType, delivery_status: 'pending', created_at: entry.created_at };
			saveStaticDb(db);
			return { notification_id: nextNotifId, booking_id: booking.id, recipient_email: entry.recipient_email, event_type: eventType, subject, message: 'Client portal notification saved.' };
		}
		if (route === 'admin/slots') {
			const dateStr = String(body.date || localDateKey()).slice(0, 10);
			const defaultTimes = ['10:00 AM', '11:30 AM', '1:00 PM', '2:30 PM', '4:00 PM'];
			const staticStylists = [
				{ slug: 'jennet', name: 'Jennet Cariño', role: 'Stylist · All hair services & makeup' },
				{ slug: 'gideon', name: 'Gideon Cariño', role: 'Assistant hairdresser' },
				{ slug: 'shane', name: 'Shane Cariño', role: 'Assistant hairdresser' }
			];
			const to24 = (label) => {
				const m = String(label || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
				if (!m) return '10:00:00';
				let h = Number(m[1]) % 12;
				if (m[3].toUpperCase() === 'PM') h += 12;
				return `${String(h).padStart(2, '0')}:${m[2]}:00`;
			};
			const toMins = (label) => {
				const m = String(label || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
				if (!m) return 0;
				let h = Number(m[1]) % 12;
				if (m[3].toUpperCase() === 'PM') h += 12;
				return h * 60 + Number(m[2]);
			};
			return {
				date: dateStr,
				stylists: staticStylists.map((st) => {
					const times = new Set(defaultTimes);
					db.bookingSlots.filter((s) => s.slot_date === dateStr && s.stylist === st.slug).forEach((s) => times.add(s.slot_time));
					const slots = [...times].sort((a, b) => toMins(a) - toMins(b)).map((time) => {
						const custom = db.bookingSlots.find((s) => s.slot_date === dateStr && s.stylist === st.slug && s.slot_time === time);
						const capacity = custom ? Number(custom.capacity) : 1;
						const t24 = to24(time);
						const slotBookings = db.bookings.filter((b) => (b.status || 'pending') !== 'cancelled' && b.stylist_name === st.name && String(b.appointment_at || '') === `${dateStr} ${t24}`);
						return {
							time,
							capacity,
							booked: slotBookings.length,
							remaining: Math.max(0, capacity - slotBookings.length),
							is_full: slotBookings.length >= capacity,
							is_extra: Boolean(custom?.is_extra || capacity > 1 || !defaultTimes.includes(time)),
							bookings: slotBookings.map((b) => ({ id: b.id, client_name: b.client_name, client_email: b.client_email || '', status: b.status, service_name: b.service_name }))
						};
					});
					return { ...st, slots };
				})
			};
		}
		if (route === 'admin/slots/add') {
			const dateStr = String(body.date || localDateKey()).slice(0, 10);
			const stylist = String(body.stylist || '');
			const rawTime = String(body.time || '').trim().toUpperCase().replace(/\s+/g, ' ');
			const m = rawTime.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
			if (!m) throw new Error('Enter time in 12-hour format like 5:30 PM.');
			const normTime = `${Number(m[1])}:${m[2]} ${m[3]}`;
			const addCap = Math.max(1, Math.min(20, Number(body.add_capacity || 1)));
			const defaultTimes = ['10:00 AM', '11:30 AM', '1:00 PM', '2:30 PM', '4:00 PM'];
			let row = db.bookingSlots.find((s) => s.slot_date === dateStr && s.stylist === stylist && s.slot_time === normTime);
			if (row) {
				row.capacity = Math.min(50, Number(row.capacity || 0) + addCap);
				row.is_extra = true;
			} else {
				const base = defaultTimes.includes(normTime) ? 1 : 0;
				row = { slot_date: dateStr, stylist, slot_time: normTime, capacity: Math.min(50, base + addCap), is_extra: true };
				db.bookingSlots.push(row);
			}
			saveStaticDb(db);
			return { message: `Extra slot added (${normTime}, capacity ${row.capacity}).`, slot: row };
		}
		if (route === 'admin/slots/capacity') {
			const dateStr = String(body.date || localDateKey()).slice(0, 10);
			const stylist = String(body.stylist || '');
			const rawTime = String(body.time || '').trim().toUpperCase().replace(/\s+/g, ' ');
			const m = rawTime.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
			if (!m) throw new Error('Enter a valid time slot.');
			const normTime = `${Number(m[1])}:${m[2]} ${m[3]}`;
			const cap = Math.max(0, Math.min(50, Number(body.capacity ?? 1)));
			const defaultTimes = ['10:00 AM', '11:30 AM', '1:00 PM', '2:30 PM', '4:00 PM'];
			let row = db.bookingSlots.find((s) => s.slot_date === dateStr && s.stylist === stylist && s.slot_time === normTime);
			if (row) {
				row.capacity = cap;
				row.is_extra = cap > 1 || !defaultTimes.includes(normTime);
			} else {
				row = { slot_date: dateStr, stylist, slot_time: normTime, capacity: cap, is_extra: cap > 1 || !defaultTimes.includes(normTime) };
				db.bookingSlots.push(row);
			}
			saveStaticDb(db);
			return { message: 'Slot capacity updated.', capacity: cap };
		}
		if (route === 'admin/products') {
			if (String(options.method || 'GET').toUpperCase() === 'POST') {
				const name = String(body.name || '').trim();
				const sku = String(body.sku || '').trim().toUpperCase();
				const qty = Number(body.stock_quantity ?? 0);
				const threshold = Number(body.low_stock_threshold ?? 5);
				const reminder = String(body.reminder || '').trim() || 'Restock when stock reaches the low-stock threshold.';
				if (!name || name.length > 160) throw new Error('Enter a product name (1 to 160 characters).');
				if (!sku || sku.length > 80) throw new Error('Enter a product SKU (1 to 80 characters).');
				if (!Number.isInteger(qty) || qty < 0 || qty > 1000000) throw new Error('Enter a valid non-negative stock quantity.');
				if (!Number.isInteger(threshold) || threshold < 0 || threshold > 1000000) throw new Error('Enter a valid non-negative low-stock threshold.');
				if (reminder.length > 255) throw new Error('Reminder must be 255 characters or fewer.');
				if (db.products.some((item) => String(item.sku || '').toUpperCase() === sku)) {
					throw new Error('A product with that SKU already exists.');
				}
				const product = {
					id: db.nextProductId++,
					name,
					sku,
					stock_quantity: qty,
					low_stock_threshold: threshold,
					reminder
				};
				db.products.push(product);
				saveStaticDb(db);
				return { message: 'Product added to inventory.', product };
			}
			return { products: [...db.products].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))) };
		}
		if (route === 'admin/products/stock') {
			const product = db.products.find((item) => Number(item.id) === Number(body.id));
			if (!product) throw new Error('Product not found.');
			const qty = Number(body.stock_quantity);
			if (!Number.isInteger(qty) || qty < 0 || qty > 1000000) {
				throw new Error('Enter a valid non-negative stock quantity.');
			}
			product.stock_quantity = qty;
			saveStaticDb(db);
			return { message: 'Stock quantity updated.' };
		}
		if (route === 'admin/reports') {
			return { reports: db.reports };
		}
		if (route === 'admin/reports/upload' || route === 'admin/reports/import') {
			throw new Error('Report file uploads require a PHP server. Excel, Word, and PDF exports work directly in your browser.');
		}
		if (route === 'admin/rfid') {
			return { configured: false, clients: db.clients, scans: db.scans };
		}
		if (route === 'admin/rfid/clients') {
			const name = String(body.name || '').trim();
			const uid = String(body.rfid_uid || '').trim().toUpperCase().replace(/[^A-F0-9]/g, '');
			const pts = Math.max(0, Math.round(Number(body.loyalty_points || 0)));
			if (!name || uid.length < 4) throw new Error('Enter a client name and valid hex RFID UID.');
			if (db.clients.some((c) => c.rfid_uid === uid)) throw new Error('That RFID card UID is already registered.');
			const client = { id: db.nextClientId++, name, rfid_uid: uid, loyalty_points: pts, is_active: true, created_at: new Date().toISOString() };
			db.clients.unshift(client);
			saveStaticDb(db);
			return { message: 'RFID client card registered.', client };
		}
		if (route === 'admin/rfid/clients/name') {
			const client = db.clients.find((c) => Number(c.id) === Number(body.id));
			const name = String(body.name || '').trim();
			if (!client || !name) throw new Error('Enter a valid client name.');
			client.name = name;
			saveStaticDb(db);
			return { message: 'Client renamed.', name };
		}
		if (route === 'admin/rfid/clients/points') {
			const client = db.clients.find((c) => Number(c.id) === Number(body.id));
			const pts = Math.max(0, Math.round(Number(body.loyalty_points || 0)));
			if (!client) throw new Error('Client not found.');
			client.loyalty_points = pts;
			saveStaticDb(db);
			return { message: 'Loyalty points updated.', loyalty_points: pts };
		}
		if (route === 'admin/rfid/clients/status') {
			const client = db.clients.find((c) => Number(c.id) === Number(body.id));
			if (!client) throw new Error('Client not found.');
			client.is_active = Boolean(body.is_active);
			saveStaticDb(db);
			return { message: client.is_active ? 'Card activated.' : 'Card deactivated.' };
		}
		if (route === 'admin/rfid/clients/delete') {
			db.clients = db.clients.filter((c) => Number(c.id) !== Number(body.id));
			saveStaticDb(db);
			return { message: 'Client card removed.' };
		}
		if (route === 'gallery') {
			return { items: db.galleryItems };
		}
		if (route === 'admin/gallery') {
			let title = '';
			let clientLabel = '';
			let caption = '';
			let imageUrl = '';
			if (options.body instanceof FormData) {
				title = String(options.body.get('title') || '').trim();
				clientLabel = String(options.body.get('client_label') || '').trim();
				caption = String(options.body.get('caption') || '').trim();
				const file = options.body.get('image_file');
				if (file instanceof File && file.size > 0) {
					imageUrl = await fileToCompactDataUrl(file);
				} else {
					imageUrl = String(options.body.get('image_url') || '').trim();
				}
			} else {
				title = String(body.title || '').trim();
				clientLabel = String(body.client_label || '').trim();
				caption = String(body.caption || '').trim();
				imageUrl = String(body.image_url || '').trim();
			}
			if (!title || title.length > 160) throw new Error('Enter a photo title (1 to 160 characters).');
			if (clientLabel.length > 120) throw new Error('Client / service label must be 120 characters or fewer.');
			if (caption.length > 500) throw new Error('Caption must be 500 characters or fewer.');
			if (!imageUrl || (!/^https?:\/\/.{4,490}$/i.test(imageUrl) && !imageUrl.startsWith('data:image/'))) {
				throw new Error('Upload an image file or enter a valid http(s) image URL.');
			}
			const item = {
				id: db.nextGalleryId++,
				title,
				client_label: clientLabel,
				caption,
				image_url: imageUrl,
				created_at: new Date().toISOString()
			};
			db.galleryItems.unshift(item);
			saveStaticDb(db);
			if (bookingChannel) bookingChannel.postMessage({ type: 'gallery-updated' });
			return { message: 'Gallery photo added.', item };
		}
		if (route === 'admin/gallery/delete') {
			const before = db.galleryItems.length;
			db.galleryItems = db.galleryItems.filter((g) => Number(g.id) !== Number(body.id));
			if (db.galleryItems.length === before) throw new Error('Gallery photo not found.');
			saveStaticDb(db);
			if (bookingChannel) bookingChannel.postMessage({ type: 'gallery-updated' });
			return { message: 'Gallery photo removed.' };
		}
		if (route === 'admin/client-accounts') {
			return {
				accounts: db.clientAccounts.map(({ password_hash, password_salt, ...rest }) => ({
					...rest,
					bookings: db.bookings
						.filter((b) => String(b.client_email || '').toLowerCase() === String(rest.email || '').toLowerCase())
						.slice(0, 10)
				}))
			};
		}
		if (route === 'admin/client-accounts/password') {
			const account = db.clientAccounts.find((c) => Number(c.id) === Number(body.id));
			if (!account) throw new Error('Client account not found.');
			const nextPw = String(body.new_password || '');
			if (nextPw.length < 8 || nextPw.length > 128) {
				throw new Error('New password must be at least 8 characters.');
			}
			const salt = Math.random().toString(36).slice(2, 12);
			account.password_salt = salt;
			account.password_hash = await hashClientPasswordStatic(nextPw, salt);
			account.updated_at = new Date().toISOString();
			saveStaticDb(db);
			return { message: 'Client password reset.' };
		}
		if (route === 'admin/client-accounts/delete') {
			const before = db.clientAccounts.length;
			db.clientAccounts = db.clientAccounts.filter((c) => Number(c.id) !== Number(body.id));
			if (db.clientAccounts.length === before) throw new Error('Client account not found.');
			saveStaticDb(db);
			return { message: 'Client account deleted.' };
		}
		if (route === 'admin/password') {
			if (String(body.current_password || '') !== db.adminPassword) {
				throw new Error('Current password is incorrect.');
			}
			const nextPw = String(body.new_password || '');
			if (nextPw.length < 8) throw new Error('New password must be at least 8 characters.');
			db.adminPassword = nextPw;
			saveStaticDb(db);
			return { message: 'Admin password updated in browser preview.' };
		}
		throw new Error('This feature requires the local PHP/MySQL server.');
	}

	function updateAdminClock() {
		if (!isAdminPage()) {
			clearInterval(clockTimer);
			clockTimer = null;
			return;
		}

		const now = new Date();
		const dateTime = new Intl.DateTimeFormat('en-US', {
			timeZone: philippinesTimeZone,
			weekday: 'long',
			year: 'numeric',
			month: 'long',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit',
			second: '2-digit',
			hour12: true
		});

		const timeElement = document.querySelector('#admin-philippine-time');
		timeElement.dateTime = now.toISOString();
		timeElement.textContent = dateTime.format(now);
	}

	function startAdminClock() {
		clearInterval(clockTimer);
		updateAdminClock();
		clockTimer = setInterval(updateAdminClock, 1000);
	}

	function isAdminPage() {
		return window.location.hash === '#admin11'
			&& !document.querySelector('#admin').hidden;
	}

	function escapeHtml(value) {
		return String(value).replace(/[&<>"']/g, (character) => ({
			'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
		})[character]);
	}

	function escapeXml(value) {
		return escapeHtml(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
	}

	function currency(value) {
		return `₱${Number(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	}

	async function supabaseRpcRequest(route, options = {}) {
		const method = String(options.method || 'GET').toUpperCase();
		let parsedBody = {};
		if (options.body instanceof FormData) {
			if (route !== 'admin/gallery') {
				throw new Error('Report file uploads require a PHP server. Excel, Word, and PDF exports work directly in your browser.');
			}
			const file = options.body.get('image_file');
			const imageUrl = file instanceof File && file.size > 0
				? await fileToCompactDataUrl(file)
				: String(options.body.get('image_url') || '').trim();
			parsedBody = {
				title: String(options.body.get('title') || '').trim(),
				client_label: String(options.body.get('client_label') || '').trim(),
				caption: String(options.body.get('caption') || '').trim(),
				image_url: imageUrl
			};
		} else if (typeof options.body === 'string' && options.body) {
			try { parsedBody = JSON.parse(options.body); } catch { parsedBody = {}; }
		}
		const adminToken = window.sessionStorage.getItem(ADMIN_TOKEN_KEY) || '';
		const rpcOptions = {
			method: 'POST',
			cache: 'no-store',
			credentials: 'omit',
			headers: {
				'Content-Type': 'application/json',
				apikey: supabaseKey
			},
			body: JSON.stringify({
				p_route: route,
				p_method: method,
				p_body: parsedBody,
				p_admin_token: adminToken
			})
		};
		let response;
		for (let attempt = 0; ; attempt += 1) {
			try {
				response = await fetch(apiBase, rpcOptions);
				break;
			} catch (error) {
				if (method !== 'GET' || attempt >= 2) throw error;
				await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
			}
		}
		const contentType = response.headers.get('content-type') || '';
		if (!contentType.includes('application/json')) {
			throw new Error('The salon API returned an invalid response.');
		}
		const envelope = await response.json();
		if (!response.ok) {
			throw new Error(envelope.message || envelope.error || 'The salon API request failed.');
		}
		const status = Number(envelope.status || 200);
		const data = envelope.data || {};
		if (data.admin_token) {
			window.sessionStorage.setItem(ADMIN_TOKEN_KEY, data.admin_token);
		}
		if (status === 401 || (route === 'admin/logout' && status < 400) || (route === 'admin/session' && !data.authenticated)) {
			window.sessionStorage.removeItem(ADMIN_TOKEN_KEY);
		}
		if (status === 403 && data.must_change_password) {
			mustChangePassword = true;
			setAdminTab('password');
		}
		if (status >= 400) {
			throw new Error(data.error || 'The salon API request failed.');
		}
		return data;
	}

	async function request(route, options = {}) {
		if (staticAdminMode) {
			return staticApiRequest(route, options);
		}
		if (apiIsSupabaseRpc) {
			return supabaseRpcRequest(route, options);
		}
		const allowStaticFallback = !apiCrossOrigin;
		const requestOptions = {
			...options,
			cache: 'no-store',
			credentials: apiCrossOrigin ? 'include' : 'same-origin',
			headers: {
				...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
				...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
				...(options.headers || {})
			}
		};
		let response;
		let csrfRetried = false;
		for (let attempt = 0; ; attempt += 1) {
			try {
				response = await fetch(apiUrl(route), requestOptions);
				if (response.status === 419 && !csrfRetried && route !== 'admin/session') {
					csrfRetried = true;
					try {
						const sessionResponse = await fetch(apiUrl('admin/session'), {
							cache: 'no-store',
							credentials: requestOptions.credentials,
							headers: { Accept: 'application/json' }
						});
						const sessionData = await sessionResponse.json();
						if (sessionResponse.ok && sessionData.csrf_token) {
							csrfToken = sessionData.csrf_token;
							requestOptions.headers = {
								...requestOptions.headers,
								'X-CSRF-Token': csrfToken
							};
							continue;
						}
					} catch {
						// Fall through to the original 419 response below.
					}
				}
				break;
			} catch (error) {
				if (requestOptions.method && requestOptions.method !== 'GET' || attempt >= 2) {
					if (allowStaticFallback) {
						staticAdminMode = true;
						return staticApiRequest(route, options);
					}
					throw error;
				}
				await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
			}
		}
		const contentType = response.headers.get('content-type') || '';
		if (!contentType.includes('application/json')) {
			if (allowStaticFallback) {
				staticAdminMode = true;
				return staticApiRequest(route, options);
			}
			throw new Error('The salon API returned an invalid response.');
		}
		const data = await response.json();
		if (response.status === 403 && data.must_change_password) {
			mustChangePassword = true;
			setAdminTab('password');
		}
		if (!response.ok) throw new Error(data.error || 'The salon API request failed.');
		return data;
	}

	function showLogin(message = '') {
		loginView.classList.remove('admin-hidden');
		dashboardView.classList.add('admin-hidden');
		loginMessage.textContent = message;
		window.sessionStorage.removeItem(ADMIN_TAB_KEY);
		clearInterval(refreshTimer);
		clearInterval(rfidPollTimer);
		clearInterval(bookingsPollTimer);
		bookingsPollTimer = null;
		lastBookingsSignature = '';
		lastRfidClientsSignature = '';
		lastRfidScansSignature = '';
		rfidEditInProgress = false;
		rfidSavingIds.clear();
	}

	function showDashboard() {
		loginView.classList.add('admin-hidden');
		dashboardView.classList.remove('admin-hidden');
		startAdminClock();
		const jumpToRfid = window.sessionStorage.getItem('salon_scroll_to_rfid') === '1';
		if (jumpToRfid) window.sessionStorage.removeItem('salon_scroll_to_rfid');
		const initialTab = jumpToRfid ? 'rfid' : (window.sessionStorage.getItem(ADMIN_TAB_KEY) || 'overview');
		setAdminTab(initialTab);
		loadDashboard();
		clearInterval(refreshTimer);
		refreshTimer = setInterval(() => {
			if (isAdminPage()) loadDashboard();
			else clearInterval(refreshTimer);
		}, 30000);
		clearInterval(rfidPollTimer);
		rfidPollTimer = setInterval(() => {
			if (isAdminPage() && !dashboardView.classList.contains('admin-hidden')) loadRfidPanel();
			else clearInterval(rfidPollTimer);
		}, 2500);
		clearInterval(bookingsPollTimer);
		bookingsPollTimer = setInterval(() => {
			if (isAdminPage() && !dashboardView.classList.contains('admin-hidden')) refreshBookingsLive();
			else clearInterval(bookingsPollTimer);
		}, 5000);
	}

	async function checkSession() {
		if (!isAdminPage()) return;
		startAdminClock();
		try {
			const session = await request('admin/session');
			csrfToken = session.csrf_token;
			mustChangePassword = Boolean(session.must_change_password);
			if (session.authenticated) showDashboard();
			else showLogin();
		} catch (error) {
			showLogin(`Unable to contact the salon API: ${error.message}`);
		}
	}

	function renderMetrics(summary) {
		const pending = Number(summary.pending_bookings || 0);
		const pendingBadge = document.querySelector('#admin-pending-badge');
		if (pendingBadge) {
			pendingBadge.textContent = pending.toLocaleString();
			pendingBadge.hidden = pending <= 0;
		}
		const metrics = [
			['Income today', currency(summary.income_today)],
			['Income this month', currency(summary.income_month)],
			['Bookings today', Number(summary.bookings_today).toLocaleString()],
			['Pending bookings', pending.toLocaleString()]
		];
		document.querySelector('#admin-metrics').innerHTML = metrics.map(([label, value]) =>
			`<article class="admin-metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></article>`
		).join('');
	}

	async function triggerBookingEmail(bookingId, eventType, note = '', notificationId = null) {
		if (staticAdminMode || !emailFunctionUrl || !bookingId) {
			return {
				ok: false,
				skipped: true,
				delivery_status: 'not_configured',
				message: 'Client portal notified (offline preview — email requires online Supabase Edge Function).'
			};
		}
		try {
			const adminToken = window.sessionStorage.getItem(ADMIN_TOKEN_KEY) || '';
			const res = await fetch(emailFunctionUrl, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(supabaseKey ? { apikey: supabaseKey } : {})
				},
				body: JSON.stringify({
					booking_id: Number(bookingId),
					event_type: eventType,
					admin_token: adminToken,
					note: String(note || ''),
					...(notificationId ? { notification_id: Number(notificationId) } : {})
				})
			});
			const data = await res.json();
			return data || { ok: false, message: 'No email status returned.' };
		} catch (error) {
			return { ok: false, message: error.message || 'Email request failed.' };
		}
	}

	function broadcastSlotsUpdated(extra = {}) {
		if (bookingChannel) {
			bookingChannel.postMessage({ type: 'booking-updated', at: Date.now(), ...extra });
			bookingChannel.postMessage({ type: 'slots-updated', at: Date.now(), ...extra });
		}
	}

	function statusToEventType(status) {
		if (status === 'confirmed') return 'approved';
		if (status === 'cancelled') return 'cancelled_by_admin';
		if (status === 'completed') return 'completed';
		return 'pending';
	}

	async function notifyClientForBooking({ id, eventType, note = '', existingNotificationId = null, recipientEmail = '' }) {
		let notificationId = existingNotificationId ? Number(existingNotificationId) : null;
		let recipient = recipientEmail || '';
		if (!notificationId) {
			let notifyRes = null;
			try {
				notifyRes = await request('admin/bookings/notify', {
					method: 'POST',
					body: JSON.stringify({
						booking_id: Number(id),
						event_type: eventType,
						note: String(note || '')
					})
				});
				notificationId = notifyRes?.notification_id || null;
				recipient = notifyRes?.recipient_email || recipient;
			} catch (error) {
				return { ok: false, message: `Notification failed: ${error.message}` };
			}
		}
		const emailRes = await triggerBookingEmail(id, eventType, note, notificationId);
		broadcastSlotsUpdated({ booking_id: Number(id), event_type: eventType });
		if (emailRes?.ok) {
			return { ok: true, message: `Notified ${recipient || 'client'} (Booking #${id}): Client portal notified & email sent.` };
		}
		if (emailRes?.delivery_status === 'not_configured') {
			return { ok: true, message: `Notified in Client Portal for Booking #${id} (set GMAIL_USER & GMAIL_APP_PASSWORD in Supabase to also send email to ${recipient || 'client'}).` };
		}
		return { ok: true, message: `Notified in Client Portal for Booking #${id}${emailRes?.message ? ` (${emailRes.message})` : ''}` };
	}

	function setBookingNotifyStatus(text, statusTargetEl = null) {
		const bookingBanner = document.querySelector('#admin-bookings-notify-status');
		if (bookingBanner && !statusTargetEl) bookingBanner.textContent = text;
		if (statusTargetEl) statusTargetEl.textContent = text;
		const lastUpdated = document.querySelector('#admin-last-updated');
		if (lastUpdated) lastUpdated.textContent = text;
	}

	async function adminBookingAction({ id, status, paymentStatus, paidAmount, note, emailEvent, updateStatusFirst = true, statusTargetEl = null }) {
		savingBookings.add(id);
		setBookingNotifyStatus(`Updating & notifying client for Booking #${id}…`, statusTargetEl);
		try {
			let updateRes = null;
			if (updateStatusFirst) {
				const payload = {
					id,
					status,
					payment_status: paymentStatus,
					paid_amount: paymentStatus === 'paid' ? paidAmount : ''
				};
				if (note !== undefined) payload.status_note = String(note || '');
				updateRes = await request('admin/bookings/update', {
					method: 'POST',
					body: JSON.stringify(payload)
				});
			}
			let notifyInfo = null;
			if (emailEvent) {
				let existingNotificationId = null;
				if (emailEvent === 'payment_paid' && updateRes?.payment_notification_id) {
					existingNotificationId = updateRes.payment_notification_id;
				} else if (emailEvent === statusToEventType(status) && updateRes?.status_notification_id) {
					existingNotificationId = updateRes.status_notification_id;
				}
				notifyInfo = await notifyClientForBooking({
					id,
					eventType: emailEvent,
					note: note || '',
					existingNotificationId,
					recipientEmail: updateRes?.client_email || ''
				});
			} else {
				broadcastSlotsUpdated({ booking_id: id });
			}
			lastBookingsSignature = '';
			await Promise.all([
				refreshBookingsLive(true),
				loadDashboard(),
				activeAdminTab === 'slots' ? loadSlotsPanel(true) : Promise.resolve()
			]);
			setBookingNotifyStatus(notifyInfo?.message || updateRes?.message || `Booking #${id} updated.`, statusTargetEl);
		} catch (error) {
			setBookingNotifyStatus(`Booking #${id} failed: ${error.message}`, statusTargetEl);
		} finally {
			savingBookings.delete(id);
		}
	}

	function notificationBadgeHtml(booking) {
		const email = String(booking.client_email || '').trim();
		const last = booking.last_notification;
		if (!last) {
			return email
				? '<span class="admin-tag">Portal + Email ready</span>'
				: '<span class="admin-tag unknown">No email on booking</span>';
		}
		const eventLabel = String(last.event_type || 'update').replace(/_/g, ' ');
		if (last.delivery_status === 'sent') {
			return `<span class="admin-tag recognized" title="${escapeHtml(eventLabel)}">${escapeHtml(eventLabel)} · Email sent</span>`;
		}
		if (last.delivery_status === 'not_configured') {
			return `<span class="admin-tag low-stock" title="Set GMAIL_USER and GMAIL_APP_PASSWORD in Supabase Edge Function secrets">${escapeHtml(eventLabel)} · Portal notified (SMTP pending)</span>`;
		}
		if (last.delivery_status === 'pending') {
			return `<span class="admin-tag recognized">${escapeHtml(eventLabel)} · Portal notified</span>`;
		}
		return `<span class="admin-tag unknown" title="${escapeHtml(last.error_message || '')}">${escapeHtml(eventLabel)} · Portal notified (email failed)</span>`;
	}

	async function saveBookingRow(row, options = {}) {
		const id = Number(row.dataset.bookingId);
		const statusSelect = row.querySelector('.booking-status');
		const status = statusSelect.value;
		const prevStatus = row.dataset.prevStatus || status;
		const paymentStatus = row.querySelector('.booking-payment').value;
		const paidAmount = row.querySelector('.booking-amount').value;
		const stateBadge = row.querySelector('.booking-save-state');
		if (paymentStatus === 'paid' && paidAmount === '') {
			stateBadge.className = 'admin-tag unknown booking-save-state';
			stateBadge.textContent = 'Enter price';
			return;
		}
		let statusNote = row.dataset.statusNote || '';
		let hasNoteUpdate = false;
		if (options.statusChanged && status === 'cancelled') {
			const reason = window.prompt('Optional cancellation reason to send to client (portal & email):', statusNote);
			if (reason === null) {
				statusSelect.value = prevStatus;
				return;
			}
			statusNote = reason.trim();
			hasNoteUpdate = true;
		}
		savingBookings.add(id);
		stateBadge.className = 'admin-tag booking-save-state';
		stateBadge.textContent = 'Saving…';
		try {
			const payload = {
				id,
				status,
				payment_status: paymentStatus,
				paid_amount: paidAmount
			};
			if (hasNoteUpdate) payload.status_note = statusNote;
			const res = await request('admin/bookings/update', {
				method: 'POST',
				body: JSON.stringify(payload)
			});
			row.dataset.prevStatus = status;
			if (hasNoteUpdate) row.dataset.statusNote = statusNote;
			const notices = [];
			if (res?.status_changed) {
				const statusNotify = await notifyClientForBooking({
					id,
					eventType: statusToEventType(status),
					note: statusNote,
					existingNotificationId: res.status_notification_id || null,
					recipientEmail: res.client_email || ''
				});
				if (statusNotify?.message) notices.push(statusNotify.message);
			}
			if (res?.payment_changed && paymentStatus === 'paid') {
				const payNotify = await notifyClientForBooking({
					id,
					eventType: 'payment_paid',
					existingNotificationId: res.payment_notification_id || null,
					recipientEmail: res.client_email || ''
				});
				if (payNotify?.message) notices.push(payNotify.message);
			}
			if (!res?.status_changed && !(res?.payment_changed && paymentStatus === 'paid')) {
				broadcastSlotsUpdated({ booking_id: id });
			}
			const summary = await request('admin/summary');
			reportData = summary;
			['#admin-report-excel', '#admin-report-word', '#admin-report-pdf'].forEach((selector) => {
				document.querySelector(selector).disabled = false;
			});
			renderMetrics(summary);
			lastBookingsSignature = '';
			stateBadge.className = 'admin-tag recognized booking-save-state';
			stateBadge.textContent = 'Saved';
			setBookingNotifyStatus(notices.join(' · ') || `Booking #${id} saved.`);
			savingBookings.delete(id);
			await refreshBookingsLive(true);
		} catch (error) {
			stateBadge.className = 'admin-tag unknown booking-save-state';
			stateBadge.textContent = 'Failed';
			setBookingNotifyStatus(`Booking update failed: ${error.message}`);
		} finally {
			savingBookings.delete(id);
		}
	}

	async function refreshBookingsLive(force = false) {
		if (mustChangePassword || !isAdminPage() || dashboardView.classList.contains('admin-hidden') || savingBookings.size > 0) return;
		try {
			const [summary, bookingData] = await Promise.all([
				request('admin/summary'),
				request('admin/bookings')
			]);
			reportData = summary;
			['#admin-report-excel', '#admin-report-word', '#admin-report-pdf'].forEach((selector) => {
				document.querySelector(selector).disabled = false;
			});
			renderMetrics(summary);
			renderBookings(bookingData.bookings, force);
			document.querySelector('#admin-last-updated').textContent = '';
		} catch (error) {
			document.querySelector('#admin-last-updated').textContent = `Could not refresh bookings: ${error.message}`;
		}
	}

	function renderBookings(bookings, force = false) {
		const body = document.querySelector('#admin-bookings');
		if (!force && (savingBookings.size > 0 || document.activeElement?.closest('#admin-bookings'))) return;
		const signature = JSON.stringify(bookings);
		if (!force && signature === lastBookingsSignature) return;
		lastBookingsSignature = signature;

		if (!bookings.length) {
			body.innerHTML = '<tr><td class="admin-empty" colspan="7">No booking requests have been received yet.</td></tr>';
			return;
		}
		const statusLabels = {
			pending: 'Pending',
			confirmed: 'Approved (Confirmed)',
			completed: 'Completed',
			cancelled: 'Cancelled'
		};
		body.innerHTML = bookings.map((booking) => {
			const date = new Date(booking.appointment_at.replace(' ', 'T'));
			const dateLabel = Number.isNaN(date.getTime())
				? escapeHtml(booking.appointment_at)
				: escapeHtml(date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
			const amount = booking.paid_amount ?? booking.quoted_amount;
			const reward = booking.reward_requested ? ' · reward requested' : '';
			const methodLabel = booking.payment_method === 'gcash' ? 'GCash' : 'Cash';
			const cancelMeta = booking.status === 'cancelled' && booking.cancelled_by
				? `<div class="admin-message" style="padding:3px 0 0">Cancelled by ${escapeHtml(booking.cancelled_by)}</div>`
				: '';
			const noteMeta = booking.status_note
				? `<div class="admin-message" style="padding:3px 0 0">Note: ${escapeHtml(booking.status_note)}</div>`
				: '';
			const canApprove = booking.status !== 'confirmed' && booking.status !== 'completed';
			const canCancel = booking.status !== 'cancelled' && booking.status !== 'completed';
			return `<tr data-booking-id="${booking.id}" data-prev-status="${escapeHtml(booking.status)}" data-status-note="${escapeHtml(booking.status_note || '')}" data-client-email="${escapeHtml(booking.client_email || '')}">
				<td>
					<strong>${escapeHtml(booking.client_name)}</strong>
					${booking.client_email ? `<div class="admin-message" style="padding:3px 0 0">${escapeHtml(booking.client_email)}</div>` : ''}
					${reward ? `<div class="admin-message" style="padding:3px 0 0">${escapeHtml(reward.trim())}</div>` : ''}
				</td>
				<td>${escapeHtml(booking.service_name)}<div class="admin-message" style="padding:4px 0 0">${escapeHtml(booking.stylist_name)}</div></td>
				<td>${dateLabel}</td>
				<td><input class="booking-amount" type="number" min="0" max="10000000" step="0.01" value="${Number(amount).toFixed(2)}" aria-label="Collected amount in PHP"></td>
				<td><select class="booking-status" aria-label="Booking status">
					${['pending', 'confirmed', 'completed', 'cancelled'].map((status) => `<option value="${status}" ${booking.status === status ? 'selected' : ''}>${statusLabels[status]}</option>`).join('')}
				</select>${cancelMeta}${noteMeta}</td>
				<td><select class="booking-payment" aria-label="Payment status">
					<option value="unpaid" ${booking.payment_status === 'unpaid' ? 'selected' : ''}>Unpaid</option>
					<option value="paid" ${booking.payment_status === 'paid' ? 'selected' : ''}>Paid</option>
				</select><div class="admin-message" style="padding:4px 0 0">Method: ${methodLabel}</div></td>
				<td>
					<div class="admin-action-group">
						<button class="admin-secondary-button admin-btn-notify-main booking-notify-btn" type="button">🔔 Notify client</button>
						<span class="admin-tag booking-save-state" aria-live="polite">Synced</span>
					</div>
					<div class="admin-action-group" style="margin-top:6px">
						${canApprove ? '<button class="admin-secondary-button admin-btn-approve booking-approve-btn" type="button">Approve</button>' : ''}
						${canCancel ? '<button class="admin-secondary-button admin-btn-cancel booking-cancel-btn" type="button">Cancel</button>' : ''}
						<button class="admin-secondary-button admin-btn-notify booking-pay-notify-btn" type="button">Email payment</button>
						${notificationBadgeHtml(booking)}
					</div>
				</td>
			</tr>`;
		}).join('');

		body.querySelectorAll('tr[data-booking-id]').forEach((row) => {
			const id = Number(row.dataset.bookingId);
			const triggerSave = (statusChanged = false) => {
				clearTimeout(bookingDebounceTimers.get(id));
				bookingDebounceTimers.delete(id);
				saveBookingRow(row, { statusChanged });
			};
			row.querySelector('.booking-status').addEventListener('change', () => triggerSave(true));
			row.querySelector('.booking-payment').addEventListener('change', () => triggerSave(false));
			const amountInput = row.querySelector('.booking-amount');
			amountInput.addEventListener('input', () => {
				clearTimeout(bookingDebounceTimers.get(id));
				bookingDebounceTimers.set(id, setTimeout(() => {
					bookingDebounceTimers.delete(id);
					saveBookingRow(row, { statusChanged: false });
				}, 600));
			});
			amountInput.addEventListener('change', () => triggerSave(false));

			row.querySelector('.booking-approve-btn')?.addEventListener('click', () => {
				const paymentStatus = row.querySelector('.booking-payment').value;
				const paidAmount = row.querySelector('.booking-amount').value;
				adminBookingAction({
					id,
					status: 'confirmed',
					paymentStatus,
					paidAmount,
					emailEvent: 'approved'
				});
			});
			row.querySelector('.booking-cancel-btn')?.addEventListener('click', () => {
				const reason = window.prompt('Optional cancellation reason to send to client (portal & email):', row.dataset.statusNote || '');
				if (reason === null) return;
				const paymentStatus = row.querySelector('.booking-payment').value;
				const paidAmount = row.querySelector('.booking-amount').value;
				adminBookingAction({
					id,
					status: 'cancelled',
					paymentStatus,
					paidAmount,
					note: reason,
					emailEvent: 'cancelled_by_admin'
				});
			});
			row.querySelector('.booking-notify-btn')?.addEventListener('click', async () => {
				let currentEmail = String(row.dataset.clientEmail || '').trim();
				const currentStatus = row.querySelector('.booking-status').value;
				const paymentStatus = row.querySelector('.booking-payment').value;
				const paidAmount = row.querySelector('.booking-amount').value;
				if (!currentEmail) {
					const entered = window.prompt('This booking has no email yet. Enter client official email (or leave blank to notify in Client Portal only):', '');
					if (entered === null) return;
					currentEmail = entered.trim().toLowerCase();
					if (currentEmail) {
						try {
							await request('admin/bookings/update', {
								method: 'POST',
								body: JSON.stringify({
									id,
									status: currentStatus,
									payment_status: paymentStatus,
									paid_amount: paymentStatus === 'paid' ? paidAmount : '',
									client_email: currentEmail
								})
							});
							row.dataset.clientEmail = currentEmail;
						} catch (error) {
							setBookingNotifyStatus(`Could not save email for Booking #${id}: ${error.message}`);
							return;
						}
					}
				}
				const note = window.prompt(`Message/note for ${currentEmail || 'client'} (${statusLabels[currentStatus]}):`, row.dataset.statusNote || '');
				if (note === null) return;
				adminBookingAction({
					id,
					status: currentStatus,
					paymentStatus,
					paidAmount,
					note,
					emailEvent: statusToEventType(currentStatus),
					updateStatusFirst: note.trim() !== (row.dataset.statusNote || '').trim()
				});
			});
			row.querySelector('.booking-pay-notify-btn')?.addEventListener('click', async () => {
				let currentEmail = String(row.dataset.clientEmail || '').trim();
				const currentStatus = row.querySelector('.booking-status').value;
				const paymentStatus = row.querySelector('.booking-payment').value;
				const paidAmount = row.querySelector('.booking-amount').value;
				if (!currentEmail) {
					const entered = window.prompt('This booking has no email yet. Enter client official email (or leave blank for Client Portal only):', '');
					if (entered === null) return;
					currentEmail = entered.trim().toLowerCase();
					if (currentEmail) {
						await request('admin/bookings/update', {
							method: 'POST',
							body: JSON.stringify({
								id,
								status: currentStatus,
								payment_status: paymentStatus,
								paid_amount: paymentStatus === 'paid' ? paidAmount : '',
								client_email: currentEmail
							})
						});
					}
				}
				adminBookingAction({
					id,
					status: currentStatus,
					paymentStatus,
					paidAmount,
					emailEvent: paymentStatus === 'paid' ? 'payment_paid' : 'payment_reminder',
					updateStatusFirst: false
				});
			});
		});
	}

	function renderProducts(products) {
		const addForm = document.querySelector('#admin-product-add-form');
		if (addForm) addForm.hidden = false;
		const actionCol = document.querySelector('#admin-products-action-col');
		if (actionCol) actionCol.hidden = false;
		const messageEl = document.querySelector('#admin-products-message');

		const body = document.querySelector('#admin-products');
		if (!products.length) {
			body.innerHTML = '<tr><td class="admin-empty" colspan="6">No active products are in inventory.</td></tr>';
			return;
		}
		body.innerHTML = products.map((product) => {
			const low = product.stock_quantity <= product.low_stock_threshold;
			const reminder = low ? product.reminder : 'Stock level is healthy.';
			return `<tr data-product-id="${product.id}">
				<td><strong>${escapeHtml(product.name)}</strong></td>
				<td>${escapeHtml(product.sku)}</td>
				<td><input class="product-stock" type="number" min="0" max="1000000" step="1" value="${product.stock_quantity}" aria-label="Stock quantity"></td>
				<td>${product.low_stock_threshold}</td>
				<td><span class="admin-tag ${low ? 'low-stock' : ''}">${escapeHtml(reminder)}</span></td>
				<td><button class="admin-secondary-button product-save" type="button">Save stock</button></td>
			</tr>`;
		}).join('');
		body.querySelectorAll('.product-save').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('tr');
				const productName = row.querySelector('td strong')?.textContent || 'product';
				const qty = Number(row.querySelector('.product-stock').value);
				button.disabled = true;
				if (messageEl) messageEl.textContent = `Saving stock for ${productName}…`;
				try {
					await request('admin/products/stock', {
						method: 'POST',
						body: JSON.stringify({
							id: Number(row.dataset.productId),
							stock_quantity: qty
						})
					});
					if (messageEl) messageEl.textContent = `Saved stock for ${productName} (${qty}).`;
					await loadDashboard();
				} catch (error) {
					if (messageEl) messageEl.textContent = `Stock update failed: ${error.message}`;
					document.querySelector('#admin-last-updated').textContent = `Stock update failed: ${error.message}`;
				} finally {
					button.disabled = false;
				}
			});
		});
	}

	function reportSections() {
		if (!reportData) throw new Error('Report data is still loading. Refresh the dashboard and try again.');
		return [
			{
				title: 'Dashboard summary',
				headers: ['Metric', 'Value'],
				rows: [
					['Income today (PHP)', reportData.income_today],
					['Income this month (PHP)', reportData.income_month],
					['Bookings today', reportData.bookings_today],
					['Pending bookings', reportData.pending_bookings]
				]
			}
		];
	}

	function downloadReportFile(content, type, filename) {
		const url = URL.createObjectURL(new Blob([content], { type }));
		const link = document.createElement('a');
		link.href = url;
		link.download = filename;
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	function zipReportFiles(files, type) {
		const encoder = new TextEncoder();
		let crcTable;
		const crc32 = (bytes) => {
			if (!crcTable) {
				crcTable = Array.from({ length: 256 }, (_, value) => {
					let crc = value;
					for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
					return crc >>> 0;
				});
			}
			let crc = 0xffffffff;
			bytes.forEach((byte) => { crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8); });
			return (crc ^ 0xffffffff) >>> 0;
		};
		const localParts = [];
		const centralParts = [];
		let offset = 0;

		files.forEach(([filename, content]) => {
			const name = encoder.encode(filename);
			const data = encoder.encode(content);
			const checksum = crc32(data);
			const local = new Uint8Array(30 + name.length + data.length);
			const localView = new DataView(local.buffer);
			localView.setUint32(0, 0x04034b50, true);
			localView.setUint16(4, 20, true);
			localView.setUint16(6, 0x0800, true);
			localView.setUint16(12, 0x0021, true);
			localView.setUint32(14, checksum, true);
			localView.setUint32(18, data.length, true);
			localView.setUint32(22, data.length, true);
			localView.setUint16(26, name.length, true);
			local.set(name, 30);
			local.set(data, 30 + name.length);
			localParts.push(local);

			const central = new Uint8Array(46 + name.length);
			const centralView = new DataView(central.buffer);
			centralView.setUint32(0, 0x02014b50, true);
			centralView.setUint16(4, 0x0314, true);
			centralView.setUint16(6, 20, true);
			centralView.setUint16(8, 0x0800, true);
			centralView.setUint16(14, 0x0021, true);
			centralView.setUint32(16, checksum, true);
			centralView.setUint32(20, data.length, true);
			centralView.setUint32(24, data.length, true);
			centralView.setUint16(28, name.length, true);
			centralView.setUint32(42, offset, true);
			central.set(name, 46);
			centralParts.push(central);
			offset += local.length;
		});

		const centralSize = centralParts.reduce((size, part) => size + part.length, 0);
		const end = new Uint8Array(22);
		const endView = new DataView(end.buffer);
		endView.setUint32(0, 0x06054b50, true);
		endView.setUint16(8, files.length, true);
		endView.setUint16(10, files.length, true);
		endView.setUint32(12, centralSize, true);
		endView.setUint32(16, offset, true);
		return new Blob([...localParts, ...centralParts, end], { type });
	}

	function reportSheetXml() {
		const rows = [
			["Jen's Salon report"],
			['Generated', new Date().toLocaleString()],
			[],
			...reportSections().flatMap((section) => [[section.title], section.headers, ...section.rows, []])
		];
		const columnName = (index) => {
			let name = '';
			while (index > 0) {
				index -= 1;
				name = String.fromCharCode(65 + (index % 26)) + name;
				index = Math.floor(index / 26);
			}
			return name;
		};
		const cells = rows.map((row, rowIndex) => {
			const values = row.map((value, columnIndex) => {
				if (value === '' || value === null || value === undefined) return '';
				const reference = `${columnName(columnIndex + 1)}${rowIndex + 1}`;
				if (typeof value === 'number' && Number.isFinite(value)) {
					return `<c r="${reference}"><v>${value}</v></c>`;
				}
				return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
			}).join('');
			return `<row r="${rowIndex + 1}">${values}</row>`;
		}).join('');
		return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${cells}</sheetData></worksheet>`;
	}

	function downloadExcelReport() {
		try {
			const workbook = [
				['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
				['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
				['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Salon report" sheetId="1" r:id="rId1"/></sheets></workbook>'],
				['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
				['xl/worksheets/sheet1.xml', reportSheetXml()]
			];
			const blob = zipReportFiles(workbook, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
			downloadReportFile(blob, blob.type, 'jen-salon-report.xlsx');
		} catch (error) {
			document.querySelector('#admin-report-message').textContent = error.message;
		}
	}

	function reportDocumentHtml() {
		const sections = reportSections().map((section) => `
			<h2>${escapeHtml(section.title)}</h2>
			<table><thead><tr>${section.headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('')}</tr></thead>
			<tbody>${section.rows.length
				? section.rows.map((row) => `<tr>${row.map((value) => `<td>${escapeHtml(value ?? '')}</td>`).join('')}</tr>`).join('')
				: `<tr><td colspan="${section.headers.length}">No ${escapeHtml(section.title.toLowerCase())} to report.</td></tr>`}</tbody></table>
		`).join('');
		return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Jen's Salon report</title>
			<style>body{font:12px Arial,sans-serif;color:#211e1c}h1{font:28px Georgia,serif}h2{margin-top:24px;color:#805b65}table{width:100%;border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #ddd;padding:6px;text-align:left}th{background:#f4f0eb}p{color:#77716e}@media print{h2{break-after:avoid}tr{break-inside:avoid}}</style>
			</head><body><h1>Jen's Salon report</h1><p>Generated ${escapeHtml(new Date().toLocaleString())}</p>${sections}</body></html>`;
	}

	function downloadWordReport() {
		try {
			const paragraph = (text, bold = false) => `<w:p><w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
			const table = (headers, rows) => {
				const makeRow = (values, bold = false) => `<w:tr>${values.map((value) =>
					`<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/></w:tcPr>${paragraph(value ?? '', bold)}</w:tc>`
				).join('')}</w:tr>`;
				return `<w:tbl><w:tblPr><w:tblLayout w:type="autofit"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="B8AAA3"/><w:left w:val="single" w:sz="4" w:space="0" w:color="B8AAA3"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="B8AAA3"/><w:right w:val="single" w:sz="4" w:space="0" w:color="B8AAA3"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="B8AAA3"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="B8AAA3"/></w:tblBorders></w:tblPr>${makeRow(headers, true)}${rows.map((row) => makeRow(row)).join('')}</w:tbl>`;
			};
			const body = [
				paragraph("Jen's Salon report", true),
				paragraph(`Generated ${new Date().toLocaleString()}`),
				...reportSections().flatMap((section) => [
					paragraph(section.title, true),
					table(section.headers, section.rows.length ? section.rows : [[`No ${section.title.toLowerCase()} to report.`]])
				])
			].join('');
			const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/></w:sectPr></w:body></w:document>`;
			const docx = [
				['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
				['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
				['word/document.xml', documentXml]
			];
			const blob = zipReportFiles(docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
			downloadReportFile(blob, blob.type, 'jen-salon-report.docx');
		} catch (error) {
			document.querySelector('#admin-report-message').textContent = error.message;
		}
	}

	function printPdfReport() {
		try {
			const printWindow = window.open('', '_blank');
			if (!printWindow) throw new Error('Allow pop-ups to open the report and save it as PDF.');
			printWindow.document.open();
			printWindow.document.write(reportDocumentHtml());
			printWindow.document.close();
			setTimeout(() => {
				printWindow.focus();
				printWindow.print();
			}, 300);
		} catch (error) {
			document.querySelector('#admin-report-message').textContent = error.message;
		}
	}

	function renderReports(reports) {
		const body = document.querySelector('#admin-reports');
		if (!reports.length) {
			body.innerHTML = '<tr><td class="admin-empty" colspan="5">No reports have been uploaded.</td></tr>';
			return;
		}
		body.innerHTML = reports.map((report) => {
			const uploaded = new Date(report.uploaded_at.replace(' ', 'T'));
			const uploadedLabel = Number.isNaN(uploaded.getTime())
				? escapeHtml(report.uploaded_at)
				: escapeHtml(uploaded.toLocaleString());
			const status = report.imported_at ? 'Imported' : report.extension === 'csv' ? 'CSV not imported' : 'Archived';
			return `<tr>
				<td><strong>${escapeHtml(report.original_name)}</strong><div>${(report.file_size / 1024).toFixed(1)} KB</div></td>
				<td>${escapeHtml(report.extension.toUpperCase())}</td>
				<td>${uploadedLabel}</td>
				<td>${status}</td>
				<td><a class="admin-report-link" href="${escapeHtml(apiUrl('admin/reports/download'))}&amp;id=${report.id}">Download</a></td>
			</tr>`;
		}).join('');
	}

	function showImportPreview(preview, report) {
		const panel = document.querySelector('#admin-report-preview');
		const message = document.querySelector('#admin-report-preview-message');
		const importButton = document.querySelector('#admin-report-import');
		panel.hidden = false;
		pendingImportId = preview.importable ? report.id : null;
		importButton.hidden = !preview.importable;
		message.textContent = preview.message;
		if (preview.errors.length) {
			message.textContent += ` ${preview.errors.join(' ')}`;
		}
	}

	function renderRfidPanel(rfidData, force = false) {
		const statusPill = document.querySelector('#admin-rfid-status');
		const latestEl = document.querySelector('#admin-rfid-latest');
		const useLatestButton = document.querySelector('#admin-rfid-use-latest');
		const clientsBody = document.querySelector('#admin-rfid-clients');
		const scansBody = document.querySelector('#admin-rfid-scans');
		if (!statusPill || !clientsBody || !scansBody) return;
		if (!clientsBody.dataset.editTracking) {
			clientsBody.dataset.editTracking = '1';
			const markEditing = () => { rfidEditInProgress = true; };
			clientsBody.addEventListener('pointerdown', markEditing);
			clientsBody.addEventListener('mousedown', markEditing);
			clientsBody.addEventListener('focusin', markEditing);
			clientsBody.addEventListener('input', (event) => {
				if (event.target instanceof HTMLInputElement && event.target.matches('.rfid-client-name-input, .rfid-client-points')) {
					event.target.dataset.dirty = '1';
					rfidEditInProgress = true;
				}
			});
			clientsBody.addEventListener('focusout', () => {
				setTimeout(() => {
					rfidEditInProgress = clientsBody.contains(document.activeElement)
						|| hasDirtyRfidInputs(clientsBody)
						|| rfidSavingIds.size > 0;
				}, 150);
			});
		}

		statusPill.classList.toggle('ready', Boolean(rfidData.configured));
		statusPill.innerHTML = `<span class="rfid-status-dot" aria-hidden="true"></span><span>${rfidData.configured ? 'ESP32 RFID API ready' : 'API key not configured'}</span>`;

		const latestScan = rfidData.scans[0] || null;
		if (latestScan) {
			latestScannedUid = latestScan.card_uid;
			const scannedAt = new Date(latestScan.scanned_at.replace(' ', 'T'));
			const timeLabel = Number.isNaN(scannedAt.getTime()) ? latestScan.scanned_at : scannedAt.toLocaleString();
			const who = latestScan.result === 'recognized' && latestScan.client_name
				? `Recognized: <strong>${escapeHtml(latestScan.client_name)}</strong>`
				: 'Unregistered card';
			latestEl.innerHTML = `Latest tap: <span class="rfid-uid-code">${escapeHtml(latestScan.card_uid)}</span> · ${who} (${escapeHtml(timeLabel)})`;
			useLatestButton.hidden = false;
		} else {
			latestScannedUid = '';
			latestEl.textContent = 'No RFID card scans recorded yet. Tap a card on the ESP32 reader.';
			useLatestButton.hidden = true;
		}

		const scansList = Array.isArray(rfidData.scans) ? rfidData.scans : [];
		const scansSig = JSON.stringify(scansList);
		if (force || scansSig !== lastRfidScansSignature) {
			lastRfidScansSignature = scansSig;
			if (!scansList.length) {
				scansBody.innerHTML = '<tr><td class="admin-empty" colspan="5">No RFID scans have been logged yet.</td></tr>';
			} else {
				scansBody.innerHTML = scansList.map((scan) => {
					const scanned = new Date(scan.scanned_at.replace(' ', 'T'));
					const scannedLabel = Number.isNaN(scanned.getTime()) ? scan.scanned_at : scanned.toLocaleString();
					const recognized = scan.result === 'recognized';
					return `<tr>
						<td><span class="rfid-uid-code">${escapeHtml(scan.card_uid)}</span></td>
						<td>${scan.client_name ? `<strong>${escapeHtml(scan.client_name)}</strong>` : '—'}</td>
						<td><span class="admin-tag ${recognized ? 'recognized' : 'unknown'}">${recognized ? 'Recognized' : 'Unknown'}</span></td>
						<td>${escapeHtml(scannedLabel)}</td>
						<td>${recognized ? '—' : `<button class="admin-secondary-button rfid-fill-uid" type="button" data-uid="${escapeHtml(scan.card_uid)}">Register UID</button>`}</td>
					</tr>`;
				}).join('');

				scansBody.querySelectorAll('.rfid-fill-uid').forEach((button) => {
					button.addEventListener('click', () => {
						const uidInput = document.querySelector('#admin-rfid-card-uid');
						const nameInput = document.querySelector('#admin-rfid-client-name');
						uidInput.value = button.dataset.uid;
						nameInput.focus();
					});
				});
			}
		}

		const clientsList = Array.isArray(rfidData.clients) ? rfidData.clients : [];
		const clientsSig = JSON.stringify(clientsList);
		const shouldSkipClients = !force && (
			rfidEditInProgress
			|| rfidSavingIds.size > 0
			|| hasDirtyRfidInputs(clientsBody)
			|| clientsBody.contains(document.activeElement)
			|| clientsSig === lastRfidClientsSignature
		);
		if (shouldSkipClients) return;
		lastRfidClientsSignature = clientsSig;

		if (!clientsList.length) {
			clientsBody.innerHTML = '<tr><td class="admin-empty" colspan="6">No RFID cards registered yet. Tap a card or enter a UID above.</td></tr>';
			return;
		}

		clientsBody.innerHTML = clientsList.map((client) => {
			const added = new Date(client.created_at.replace(' ', 'T'));
			const addedLabel = Number.isNaN(added.getTime()) ? client.created_at : added.toLocaleString();
			const pts = Number(client.loyalty_points || 0);
			return `<tr data-rfid-client-id="${client.id}">
				<td>
					<div class="rfid-inline-edit">
						<input class="rfid-client-name-input" type="text" maxlength="120" value="${escapeHtml(client.name)}" aria-label="Client name" />
						<button class="admin-secondary-button rfid-name-save" type="button">Rename</button>
					</div>
				</td>
				<td><span class="rfid-uid-code">${escapeHtml(client.rfid_uid)}</span></td>
				<td>
					<div class="rfid-inline-edit">
						<input class="rfid-client-points" type="number" min="0" max="1000000" step="1" value="${pts}" aria-label="Loyalty points" />
						<button class="admin-secondary-button rfid-points-save" type="button">Save</button>
						${pts >= 250 ? `<button class="admin-secondary-button rfid-points-redeem" type="button" data-points="${pts}">Redeem -250</button>` : ''}
					</div>
				</td>
				<td><span class="admin-tag ${client.is_active ? 'recognized' : 'unknown'}">${client.is_active ? 'Active' : 'Inactive'}</span></td>
				<td>${escapeHtml(addedLabel)}</td>
				<td>
					<button class="admin-secondary-button rfid-client-toggle" type="button" data-next-active="${client.is_active ? '0' : '1'}">${client.is_active ? 'Deactivate' : 'Activate'}</button>
					<button class="admin-secondary-button rfid-client-delete" type="button">Remove</button>
				</td>
			</tr>`;
		}).join('');

		const runRfidClientAction = async (row, button, work, successText, errorPrefix) => {
			const clientId = Number(row.dataset.rfidClientId);
			const message = document.querySelector('#admin-rfid-message');
			rfidDataEpoch += 1;
			rfidSavingIds.add(clientId);
			button.disabled = true;
			if (message) message.textContent = 'Saving…';
			try {
				const result = await work(clientId);
				row.querySelectorAll('input').forEach((input) => { delete input.dataset.dirty; });
				rfidSavingIds.delete(clientId);
				rfidEditInProgress = hasDirtyRfidInputs(clientsBody);
				lastRfidClientsSignature = '';
				if (message) message.textContent = successText(result);
				await loadRfidPanel(true);
			} catch (error) {
				rfidSavingIds.delete(clientId);
				rfidEditInProgress = clientsBody.contains(document.activeElement) || hasDirtyRfidInputs(clientsBody);
				if (message) message.textContent = `${errorPrefix}: ${error.message}`;
			} finally {
				button.disabled = false;
			}
		};

		clientsBody.querySelectorAll('.rfid-client-name-input').forEach((input) => {
			input.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					input.closest('tr')?.querySelector('.rfid-name-save')?.click();
				}
			});
		});
		clientsBody.querySelectorAll('.rfid-client-points').forEach((input) => {
			input.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					input.closest('tr')?.querySelector('.rfid-points-save')?.click();
				}
			});
		});

		clientsBody.querySelectorAll('.rfid-name-save').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('tr');
				const nameInput = row.querySelector('.rfid-client-name-input');
				const nameVal = nameInput.value.trim();
				const message = document.querySelector('#admin-rfid-message');
				if (!nameVal) {
					if (message) message.textContent = 'Enter a valid client name.';
					nameInput.focus();
					return;
				}
				await runRfidClientAction(
					row,
					button,
					(clientId) => request('admin/rfid/clients/name', {
						method: 'POST',
						body: JSON.stringify({ id: clientId, name: nameVal })
					}),
					(result) => `${result.message} (${result.name})`,
					'Could not rename client'
				);
			});
		});

		clientsBody.querySelectorAll('.rfid-points-save').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('tr');
				const pointsInput = row.querySelector('.rfid-client-points');
				const pointsVal = Number(pointsInput.value);
				const message = document.querySelector('#admin-rfid-message');
				if (pointsInput.value.trim() === '' || !Number.isInteger(pointsVal) || pointsVal < 0 || pointsVal > 1000000) {
					if (message) message.textContent = 'Enter a valid non-negative loyalty points balance.';
					pointsInput.focus();
					return;
				}
				await runRfidClientAction(
					row,
					button,
					(clientId) => request('admin/rfid/clients/points', {
						method: 'POST',
						body: JSON.stringify({ id: clientId, loyalty_points: pointsVal })
					}),
					(result) => `${result.message} (${result.loyalty_points} pts)`,
					'Could not update points'
				);
			});
		});

		clientsBody.querySelectorAll('.rfid-points-redeem').forEach((button) => {
			button.addEventListener('click', async () => {
				const currentPts = Number(button.dataset.points || 0);
				if (currentPts < 250 || !window.confirm('Redeem 250 loyalty points for 10% off?')) return;
				const row = button.closest('tr');
				await runRfidClientAction(
					row,
					button,
					(clientId) => request('admin/rfid/clients/points', {
						method: 'POST',
						body: JSON.stringify({ id: clientId, loyalty_points: currentPts - 250 })
					}),
					(result) => `250 points redeemed! Remaining: ${result.loyalty_points} pts.`,
					'Could not redeem points'
				);
			});
		});

		clientsBody.querySelectorAll('.rfid-client-toggle').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('tr');
				await runRfidClientAction(
					row,
					button,
					(clientId) => request('admin/rfid/clients/status', {
						method: 'POST',
						body: JSON.stringify({ id: clientId, is_active: button.dataset.nextActive === '1' })
					}),
					(result) => result.message,
					'Could not update card status'
				);
			});
		});

		clientsBody.querySelectorAll('.rfid-client-delete').forEach((button) => {
			button.addEventListener('click', async () => {
				if (!window.confirm('Remove this registered RFID client card?')) return;
				const row = button.closest('tr');
				await runRfidClientAction(
					row,
					button,
					(clientId) => request('admin/rfid/clients/delete', {
						method: 'POST',
						body: JSON.stringify({ id: clientId })
					}),
					(result) => result.message,
					'Could not remove card'
				);
			});
		});
	}

	async function loadRfidPanel(force = false) {
		if (mustChangePassword) return;
		if (!force && rfidPollInFlight) return;
		rfidPollInFlight = true;
		const myEpoch = rfidDataEpoch;
		try {
			const rfidData = await request('admin/rfid');
			if (!force && myEpoch !== rfidDataEpoch) return;
			renderRfidPanel(rfidData, force);
		} catch (error) {
			const message = document.querySelector('#admin-rfid-message');
			if (message) message.textContent = `Could not refresh RFID data: ${error.message}`;
		} finally {
			rfidPollInFlight = false;
		}
	}

	function renderGallery(items) {
		const container = document.querySelector('#admin-gallery-list');
		if (!container) return;
		const list = Array.isArray(items) ? items : [];
		if (!list.length) {
			container.innerHTML = '<div class="admin-empty" style="grid-column:1/-1;padding:14px 4px">No gallery photos added yet. Upload an image or paste an image URL above.</div>';
			return;
		}
		container.innerHTML = list.map((item) => {
			const dateText = item.created_at ? new Date(item.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
			return `<article class="admin-gallery-item" data-gallery-id="${Number(item.id)}">
				<img class="admin-gallery-thumb" src="${escapeHtml(assetUrl(item.image_url))}" alt="${escapeHtml(item.title)}" loading="lazy" />
				<div class="admin-gallery-meta">
					${item.client_label ? `<span class="gallery-label-pill">${escapeHtml(item.client_label)}</span>` : ''}
					<strong>${escapeHtml(item.title)}</strong>
					${item.caption ? `<p>${escapeHtml(item.caption)}</p>` : ''}
					<div class="admin-gallery-footer">
						<span style="color:var(--muted);font-size:11px">${escapeHtml(dateText)}</span>
						<button class="admin-secondary-button admin-gallery-delete" type="button">Delete</button>
					</div>
				</div>
			</article>`;
		}).join('');
		container.querySelectorAll('.admin-gallery-delete').forEach((button) => {
			button.addEventListener('click', async () => {
				const card = button.closest('[data-gallery-id]');
				const message = document.querySelector('#admin-gallery-message');
				if (!card || !window.confirm('Delete this photo from the client Gallery?')) return;
				button.disabled = true;
				try {
					const res = await request('admin/gallery/delete', {
						method: 'POST',
						body: JSON.stringify({ id: Number(card.dataset.galleryId) })
					});
					if (message) message.textContent = res.message;
					if (bookingChannel) bookingChannel.postMessage({ type: 'gallery-updated' });
					await loadDashboard();
				} catch (error) {
					if (message) message.textContent = `Delete failed: ${error.message}`;
				} finally {
					button.disabled = false;
				}
			});
		});
	}

	function renderClientAccounts(accounts) {
		const list = Array.isArray(accounts) ? accounts : [];
		const badge = document.querySelector('#admin-clients-badge');
		if (badge) {
			badge.textContent = String(list.length);
			badge.hidden = list.length === 0;
		}
		const body = document.querySelector('#admin-client-accounts');
		if (!body) return;
		if (!list.length) {
			body.innerHTML = '<tr><td class="admin-empty" colspan="6">No client accounts have signed up yet.</td></tr>';
			return;
		}
		const message = document.querySelector('#admin-client-accounts-message');
		body.innerHTML = list.map((account) => {
			const joined = account.created_at ? new Date(account.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
			const clientBookings = Array.isArray(account.bookings) ? account.bookings : [];
			const bookingsHtml = clientBookings.length
				? `<div class="admin-client-bookings">${clientBookings.map((b) => {
					const appt = new Date(String(b.appointment_at || '').replace(' ', 'T'));
					const apptLabel = Number.isNaN(appt.getTime()) ? String(b.appointment_at || '') : appt.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
					const amount = Number(b.paid_amount ?? b.quoted_amount ?? 0);
					const canApprove = b.status !== 'confirmed' && b.status !== 'completed';
					const canCancel = b.status !== 'cancelled' && b.status !== 'completed';
					const statusTagClass = b.status === 'confirmed' || b.status === 'completed' ? 'recognized' : b.status === 'cancelled' ? 'unknown' : '';
					return `<div class="admin-client-booking-row" data-booking-id="${Number(b.id)}" data-payment-status="${escapeHtml(b.payment_status || 'unpaid')}" data-amount="${amount}" data-status="${escapeHtml(b.status || 'pending')}" data-status-note="${escapeHtml(b.status_note || '')}">
						<div><strong>#${Number(b.id)} · ${escapeHtml(b.service_name)}</strong> (${escapeHtml(apptLabel)})</div>
						<div class="admin-action-group">
							<span class="admin-tag ${statusTagClass}">${escapeHtml(b.status || 'pending')}</span>
							<span class="admin-tag ${b.payment_status === 'paid' ? 'recognized' : 'low-stock'}">${escapeHtml(b.payment_status || 'unpaid')} · ₱${amount.toFixed(2)}</span>
						</div>
						<div class="admin-action-group">
							${canApprove ? '<button class="admin-secondary-button admin-btn-approve client-booking-approve" type="button">Approve</button>' : ''}
							${canCancel ? '<button class="admin-secondary-button admin-btn-cancel client-booking-cancel" type="button">Cancel</button>' : ''}
							<button class="admin-secondary-button admin-btn-notify client-booking-notify" type="button">Notify</button>
							<button class="admin-secondary-button admin-btn-notify client-booking-pay-notify" type="button">Email payment</button>
						</div>
					</div>`;
				}).join('')}</div>`
				: '<span class="admin-message" style="padding:0">No bookings yet</span>';
			return `<tr data-client-account-id="${Number(account.id)}">
				<td><strong>${escapeHtml(account.full_name)}</strong></td>
				<td>${escapeHtml(account.email)}</td>
				<td>${bookingsHtml}</td>
				<td><span class="admin-tag recognized">Protected (hashed)</span></td>
				<td>${escapeHtml(joined)}</td>
				<td>
					<div class="admin-client-reset-group">
						<input class="client-reset-password" type="password" minlength="8" maxlength="128" placeholder="New password (8+ chars)" aria-label="New password for ${escapeHtml(account.email)}" />
						<button class="admin-secondary-button client-reset-btn" type="button">Reset password</button>
						<button class="admin-secondary-button client-account-delete" type="button">Delete</button>
					</div>
				</td>
			</tr>`;
		}).join('');

		body.querySelectorAll('.client-booking-approve').forEach((button) => {
			button.addEventListener('click', () => {
				const row = button.closest('.admin-client-booking-row');
				adminBookingAction({
					id: Number(row.dataset.bookingId),
					status: 'confirmed',
					paymentStatus: row.dataset.paymentStatus || 'unpaid',
					paidAmount: row.dataset.amount || '0',
					emailEvent: 'approved',
					statusTargetEl: message
				});
			});
		});
		body.querySelectorAll('.client-booking-cancel').forEach((button) => {
			button.addEventListener('click', () => {
				const row = button.closest('.admin-client-booking-row');
				const reason = window.prompt('Optional cancellation reason to email the client:', '');
				if (reason === null) return;
				adminBookingAction({
					id: Number(row.dataset.bookingId),
					status: 'cancelled',
					paymentStatus: row.dataset.paymentStatus || 'unpaid',
					paidAmount: row.dataset.amount || '0',
					note: reason,
					emailEvent: 'cancelled_by_admin',
					statusTargetEl: message
				});
			});
		});
		body.querySelectorAll('.client-booking-notify').forEach((button) => {
			button.addEventListener('click', () => {
				const row = button.closest('.admin-client-booking-row');
				const status = row.dataset.status || 'pending';
				const note = window.prompt('Optional message/note to send to client (portal & email):', row.dataset.statusNote || '');
				if (note === null) return;
				adminBookingAction({
					id: Number(row.dataset.bookingId),
					status,
					paymentStatus: row.dataset.paymentStatus || 'unpaid',
					paidAmount: row.dataset.amount || '0',
					note,
					emailEvent: statusToEventType(status),
					updateStatusFirst: note.trim() !== (row.dataset.statusNote || '').trim(),
					statusTargetEl: message
				});
			});
		});
		body.querySelectorAll('.client-booking-pay-notify').forEach((button) => {
			button.addEventListener('click', () => {
				const row = button.closest('.admin-client-booking-row');
				const payStatus = row.dataset.paymentStatus || 'unpaid';
				adminBookingAction({
					id: Number(row.dataset.bookingId),
					status: row.dataset.status || 'pending',
					paymentStatus: payStatus,
					paidAmount: row.dataset.amount || '0',
					emailEvent: payStatus === 'paid' ? 'payment_paid' : 'payment_reminder',
					updateStatusFirst: false,
					statusTargetEl: message
				});
			});
		});
		body.querySelectorAll('.client-reset-btn').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('tr');
				const input = row.querySelector('.client-reset-password');
				const newPassword = String(input?.value || '');
				if (newPassword.length < 8) {
					if (message) message.textContent = 'Enter a new password with at least 8 characters.';
					input?.focus();
					return;
				}
				button.disabled = true;
				try {
					const res = await request('admin/client-accounts/password', {
						method: 'POST',
						body: JSON.stringify({ id: Number(row.dataset.clientAccountId), new_password: newPassword })
					});
					if (input) input.value = '';
					if (message) message.textContent = `${res.message} (${row.querySelector('td strong')?.textContent || 'client'})`;
				} catch (error) {
					if (message) message.textContent = `Password reset failed: ${error.message}`;
				} finally {
					button.disabled = false;
				}
			});
		});
		body.querySelectorAll('.client-account-delete').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('tr');
				const label = row.querySelector('td strong')?.textContent || 'this client account';
				if (!window.confirm(`Delete client account for ${label}?`)) return;
				button.disabled = true;
				try {
					const res = await request('admin/client-accounts/delete', {
						method: 'POST',
						body: JSON.stringify({ id: Number(row.dataset.clientAccountId) })
					});
					if (message) message.textContent = res.message;
					await loadDashboard();
				} catch (error) {
					if (message) message.textContent = `Delete failed: ${error.message}`;
				} finally {
					button.disabled = false;
				}
			});
		});
	}

	function renderSlotsPanel(slotData) {
		const dateInput = document.querySelector('#admin-slot-date');
		const stylistSelectEl = document.querySelector('#admin-slot-stylist');
		const grid = document.querySelector('#admin-slots-grid');
		const msgEl = document.querySelector('#admin-slots-message');
		if (!grid || !slotData) return;

		if (dateInput && !dateInput.value) {
			dateInput.value = slotData.date || localDateKey();
			dateInput.min = localDateKey();
		}
		const stylists = Array.isArray(slotData.stylists) ? slotData.stylists : [];
		if (stylistSelectEl && stylists.length) {
			const prev = stylistSelectEl.value;
			stylistSelectEl.replaceChildren(new Option('Select stylist', ''));
			stylists.forEach((st) => stylistSelectEl.add(new Option(st.name, st.slug)));
			if (prev && stylists.some((st) => st.slug === prev)) stylistSelectEl.value = prev;
			else stylistSelectEl.value = stylists[0].slug;
		}
		if (!stylists.length) {
			grid.innerHTML = '<div class="admin-empty">No active stylists found.</div>';
			return;
		}
		grid.innerHTML = stylists.map((st) => {
			const rowsHtml = (st.slots || []).map((slot) => {
				const bookingsList = Array.isArray(slot.bookings) && slot.bookings.length
					? `<div class="admin-slot-bookings">${slot.bookings.map((b) => `<span>#${Number(b.id)} ${escapeHtml(b.client_name)}${b.client_email ? ` (${escapeHtml(b.client_email)})` : ''} · ${escapeHtml(b.service_name)} [${escapeHtml(b.status)}]</span>`).join('')}</div>`
					: '<div class="admin-slot-bookings"><span>No bookings yet</span></div>';
				return `<div class="admin-slot-row ${slot.is_full ? 'is-full' : ''}" data-stylist="${escapeHtml(st.slug)}" data-time="${escapeHtml(slot.time)}" data-capacity="${Number(slot.capacity)}">
					<div class="admin-slot-row-head">
						<strong>${escapeHtml(slot.time)}</strong>
						<span class="admin-tag ${slot.is_full ? 'unknown' : 'recognized'}">${slot.is_full ? `FULL (${slot.booked}/${slot.capacity})` : `${slot.booked}/${slot.capacity} booked`}</span>
					</div>
					${bookingsList}
					<div class="admin-slot-row-actions">
						<button class="admin-secondary-button admin-slot-plus-btn" type="button">+ Add slot</button>
						<button class="admin-secondary-button admin-slot-minus-btn" type="button" ${Number(slot.capacity) <= 0 ? 'disabled' : ''}>- 1</button>
						${slot.is_extra ? '<span class="admin-tag">Extra capacity</span>' : ''}
					</div>
				</div>`;
			}).join('');
			return `<article class="admin-slot-card">
				<div><h4>${escapeHtml(st.name)}</h4><p class="admin-slot-card-sub">${escapeHtml(st.role)}</p></div>
				<div class="admin-slot-list">${rowsHtml}</div>
			</article>`;
		}).join('');

		const dateStr = dateInput?.value || slotData.date || localDateKey();
		grid.querySelectorAll('.admin-slot-plus-btn').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('.admin-slot-row');
				button.disabled = true;
				if (msgEl) msgEl.textContent = `Adding extra slot for ${row.dataset.time}…`;
				try {
					const res = await request('admin/slots/add', {
						method: 'POST',
						body: JSON.stringify({
							date: dateStr,
							stylist: row.dataset.stylist,
							time: row.dataset.time,
							add_capacity: 1
						})
					});
					if (msgEl) msgEl.textContent = res.message || 'Extra slot added.';
					broadcastSlotsUpdated();
					await loadSlotsPanel(true);
				} catch (error) {
					if (msgEl) msgEl.textContent = `Could not add slot: ${error.message}`;
				} finally {
					button.disabled = false;
				}
			});
		});

		grid.querySelectorAll('.admin-slot-minus-btn').forEach((button) => {
			button.addEventListener('click', async () => {
				const row = button.closest('.admin-slot-row');
				const nextCap = Math.max(0, Number(row.dataset.capacity || 1) - 1);
				button.disabled = true;
				if (msgEl) msgEl.textContent = `Updating capacity for ${row.dataset.time}…`;
				try {
					const res = await request('admin/slots/capacity', {
						method: 'POST',
						body: JSON.stringify({
							date: dateStr,
							stylist: row.dataset.stylist,
							time: row.dataset.time,
							capacity: nextCap
						})
					});
					if (msgEl) msgEl.textContent = res.message || 'Capacity updated.';
					broadcastSlotsUpdated();
					await loadSlotsPanel(true);
				} catch (error) {
					if (msgEl) msgEl.textContent = `Could not update slot: ${error.message}`;
				} finally {
					button.disabled = false;
				}
			});
		});
	}

	async function loadSlotsPanel(force = false) {
		if (mustChangePassword || !isAdminPage() || dashboardView.classList.contains('admin-hidden')) return;
		const dateInput = document.querySelector('#admin-slot-date');
		if (dateInput && !dateInput.value) {
			dateInput.value = localDateKey();
			dateInput.min = localDateKey();
		}
		const dateStr = dateInput?.value || localDateKey();
		try {
			const data = await request('admin/slots', {
				method: 'POST',
				body: JSON.stringify({ date: dateStr })
			});
			renderSlotsPanel(data);
		} catch (error) {
			const msgEl = document.querySelector('#admin-slots-message');
			if (msgEl) msgEl.textContent = `Could not load slots: ${error.message}`;
		}
	}

	async function loadDashboard() {
		if (refreshing || mustChangePassword || !isAdminPage() || dashboardView.classList.contains('admin-hidden')) return;
		refreshing = true;
		try {
			const [summary, bookingData, productData, reportList, rfidData, galleryData, clientAccountData] = await Promise.all([
				request('admin/summary'),
				request('admin/bookings'),
				request('admin/products'),
				request('admin/reports'),
				request('admin/rfid'),
				request('gallery'),
				request('admin/client-accounts')
			]);
			reportData = summary;
			['#admin-report-excel', '#admin-report-word', '#admin-report-pdf'].forEach((selector) => {
				document.querySelector(selector).disabled = false;
			});
			renderMetrics(summary);
			renderBookings(bookingData.bookings, lastBookingsSignature === '');
			renderProducts(productData.products);
			renderReports(reportList.reports);
			renderRfidPanel(rfidData);
			renderGallery(galleryData.items || []);
			renderClientAccounts(clientAccountData.accounts || []);
			if (activeAdminTab === 'slots') {
				await loadSlotsPanel(true);
			}
			document.querySelector('#admin-last-updated').textContent = '';
		} catch (error) {
			document.querySelector('#admin-last-updated').textContent = `Could not refresh salon data: ${error.message}`;
		} finally {
			refreshing = false;
		}
	}

	loginForm.addEventListener('submit', async (event) => {
		event.preventDefault();
		const formData = new FormData(loginForm);
		loginMessage.textContent = 'Signing in…';
		try {
			const result = await request('admin/login', {
				method: 'POST',
				body: JSON.stringify({ username: formData.get('username'), password: formData.get('password') })
			});
			csrfToken = result.csrf_token;
			mustChangePassword = Boolean(result.must_change_password);
			loginForm.reset();
			loginMessage.textContent = '';
			showDashboard();
			if (mustChangePassword) {
				const passwordMessage = document.querySelector('#admin-password-message');
				if (passwordMessage) passwordMessage.textContent = 'For security, choose a new admin password (at least 8 characters, not 1234) before using the dashboard online.';
			}
		} catch (error) {
			loginMessage.textContent = error.message;
		}
	});

	document.querySelector('#admin-report-excel').addEventListener('click', downloadExcelReport);
	document.querySelector('#admin-report-word').addEventListener('click', downloadWordReport);
	document.querySelector('#admin-report-pdf').addEventListener('click', printPdfReport);
	document.querySelector('#admin-report-upload-form').addEventListener('submit', async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const button = document.querySelector('#admin-report-upload-button');
		const message = document.querySelector('#admin-report-message');
		const previewPanel = document.querySelector('#admin-report-preview');
		pendingImportId = null;
		previewPanel.hidden = true;
		button.disabled = true;
		message.textContent = 'Uploading report…';
		try {
			const result = await request('admin/reports/upload', {
				method: 'POST',
				body: new FormData(form)
			});
			message.textContent = result.message;
			showImportPreview(result.preview, result.report);
			form.reset();
			await loadDashboard();
		} catch (error) {
			message.textContent = `Report upload failed: ${error.message}`;
		} finally {
			button.disabled = false;
		}
	});

	document.querySelector('#admin-report-import').addEventListener('click', async (event) => {
		if (!pendingImportId || !window.confirm('Import the previewed rows into bookings and inventory?')) return;
		const button = event.currentTarget;
		const message = document.querySelector('#admin-report-message');
		button.disabled = true;
		message.textContent = 'Importing report rows…';
		try {
			const result = await request('admin/reports/import', {
				method: 'POST',
				body: JSON.stringify({ id: pendingImportId })
			});
			pendingImportId = null;
			document.querySelector('#admin-report-preview').hidden = true;
			message.textContent = `${result.message} ${result.bookings} booking row(s), ${result.inventory} inventory row(s).`;
			await loadDashboard();
		} catch (error) {
			message.textContent = `Report import failed: ${error.message}`;
		} finally {
			button.disabled = false;
		}
	});

	document.querySelectorAll('.admin-tab[data-admin-tab]').forEach((tab) => {
		tab.addEventListener('click', () => setAdminTab(tab.dataset.adminTab));
	});
	document.querySelectorAll('[data-admin-goto]').forEach((button) => {
		button.addEventListener('click', () => setAdminTab(button.dataset.adminGoto));
	});
	document.querySelector('#admin-slots-refresh')?.addEventListener('click', () => loadSlotsPanel(true));
	document.querySelector('#admin-slot-date')?.addEventListener('change', () => loadSlotsPanel(true));
	document.querySelector('#admin-slot-add-form')?.addEventListener('submit', async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const formData = new FormData(form);
		const button = document.querySelector('#admin-slot-add-button');
		const msgEl = document.querySelector('#admin-slots-message');
		button.disabled = true;
		if (msgEl) msgEl.textContent = 'Adding extra slot…';
		try {
			const res = await request('admin/slots/add', {
				method: 'POST',
				body: JSON.stringify({
					date: formData.get('date'),
					stylist: formData.get('stylist'),
					time: formData.get('time'),
					add_capacity: Number(formData.get('add_capacity') || 1)
				})
			});
			if (msgEl) msgEl.textContent = res.message || 'Extra slot added.';
			document.querySelector('#admin-slot-time').value = '';
			broadcastSlotsUpdated();
			await loadSlotsPanel(true);
		} catch (error) {
			if (msgEl) msgEl.textContent = `Could not add slot: ${error.message}`;
		} finally {
			button.disabled = false;
		}
	});
	document.querySelector('#admin-rfid-refresh')?.addEventListener('click', () => loadRfidPanel(true));
	document.querySelector('#admin-rfid-use-latest')?.addEventListener('click', () => {
		if (!latestScannedUid) return;
		document.querySelector('#admin-rfid-card-uid').value = latestScannedUid;
		document.querySelector('#admin-rfid-client-name').focus();
	});
	document.querySelector('#admin-rfid-register-form')?.addEventListener('submit', async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const formData = new FormData(form);
		const button = document.querySelector('#admin-rfid-register-button');
		const message = document.querySelector('#admin-rfid-message');
		rfidDataEpoch += 1;
		button.disabled = true;
		message.textContent = 'Registering RFID card…';
		try {
			const result = await request('admin/rfid/clients', {
				method: 'POST',
				body: JSON.stringify({
					name: formData.get('name'),
					rfid_uid: formData.get('rfid_uid'),
					loyalty_points: Number(formData.get('loyalty_points') || 0)
				})
			});
			form.reset();
			lastRfidClientsSignature = '';
			message.textContent = `${result.message} (${result.client.name} · ${result.client.rfid_uid} · ${result.client.loyalty_points} pts)`;
			await loadRfidPanel(true);
		} catch (error) {
			message.textContent = `Registration failed: ${error.message}`;
		} finally {
			button.disabled = false;
		}
	});
	document.querySelector('#admin-product-add-form')?.addEventListener('submit', async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const formData = new FormData(form);
		const button = document.querySelector('#admin-product-add-button');
		const message = document.querySelector('#admin-products-message');
		button.disabled = true;
		message.textContent = 'Adding product…';
		try {
			const result = await request('admin/products', {
				method: 'POST',
				body: JSON.stringify({
					name: formData.get('name'),
					sku: formData.get('sku'),
					stock_quantity: Number(formData.get('stock_quantity') || 0),
					low_stock_threshold: Number(formData.get('low_stock_threshold') || 5),
					reminder: formData.get('reminder')
				})
			});
			form.reset();
			message.textContent = `${result.message} (${result.product.name} · ${result.product.sku} · ${result.product.stock_quantity} in stock)`;
			await loadDashboard();
		} catch (error) {
			message.textContent = `Could not add product: ${error.message}`;
		} finally {
			button.disabled = false;
		}
	});
	document.querySelector('#admin-gallery-add-form')?.addEventListener('submit', async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const titleInput = document.querySelector('#admin-gallery-title-input');
		const labelInput = document.querySelector('#admin-gallery-client-input');
		const fileInput = document.querySelector('#admin-gallery-file-input');
		const urlInput = document.querySelector('#admin-gallery-url-input');
		const captionInput = document.querySelector('#admin-gallery-caption-input');
		const button = document.querySelector('#admin-gallery-submit');
		const message = document.querySelector('#admin-gallery-message');
		const file = fileInput?.files?.[0] || null;
		button.disabled = true;
		message.textContent = 'Adding photo to gallery…';
		try {
			let result;
			if (file) {
				const formData = new FormData();
				formData.append('title', titleInput?.value || '');
				formData.append('client_label', labelInput?.value || '');
				formData.append('caption', captionInput?.value || '');
				formData.append('image_file', file);
				result = await request('admin/gallery', { method: 'POST', body: formData });
			} else {
				result = await request('admin/gallery', {
					method: 'POST',
					body: JSON.stringify({
						title: titleInput?.value || '',
						client_label: labelInput?.value || '',
						caption: captionInput?.value || '',
						image_url: urlInput?.value || ''
					})
				});
			}
			form.reset();
			message.textContent = `${result.message} (${result.item.title})`;
			if (bookingChannel) bookingChannel.postMessage({ type: 'gallery-updated' });
			await loadDashboard();
		} catch (error) {
			message.textContent = `Could not add photo: ${error.message}`;
		} finally {
			button.disabled = false;
		}
	});

	document.querySelector('#admin-logout').addEventListener('click', async () => {
		try {
			await request('admin/logout', { method: 'POST', body: '{}' });
			await checkSession();
		} catch (error) {
			document.querySelector('#admin-last-updated').textContent = `Sign-out failed: ${error.message}`;
		}
	});
	passwordForm.addEventListener('submit', async (event) => {
		event.preventDefault();
		const formData = new FormData(passwordForm);
		const message = document.querySelector('#admin-password-message');
		message.textContent = 'Updating password…';
		try {
			const result = await request('admin/password', {
				method: 'POST',
				body: JSON.stringify({
					current_password: formData.get('currentPassword'),
					new_password: formData.get('newPassword')
				})
			});
			passwordForm.reset();
			message.textContent = result.message;
			if (mustChangePassword) {
				mustChangePassword = false;
				setAdminTab('overview');
				loadDashboard();
			}
		} catch (error) {
			message.textContent = error.message;
		}
	});

	window.addEventListener('salon-admin-page', checkSession);
	window.addEventListener('salon-client-page', () => {
		clearInterval(refreshTimer);
		clearInterval(rfidPollTimer);
		clearInterval(bookingsPollTimer);
		bookingsPollTimer = null;
		lastBookingsSignature = '';
		lastRfidClientsSignature = '';
		lastRfidScansSignature = '';
		rfidEditInProgress = false;
		rfidSavingIds.clear();
		clearInterval(clockTimer);
		clockTimer = null;
	});
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden && isAdminPage() && !dashboardView.classList.contains('admin-hidden')) {
			refreshBookingsLive();
		}
	});
	if (bookingChannel) {
		bookingChannel.addEventListener('message', () => {
			if (isAdminPage() && !dashboardView.classList.contains('admin-hidden')) {
				refreshBookingsLive();
			}
		});
	}
	window.addEventListener('storage', (event) => {
		if (event.key === STATIC_DB_KEY && isAdminPage() && !dashboardView.classList.contains('admin-hidden')) {
			refreshBookingsLive();
		}
	});
	if (isAdminPage()) checkSession();
})();
