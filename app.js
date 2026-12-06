(() => {
  const $ = id => document.getElementById(id);
  const LOCAL_KEY = "notaDigital.v2.data";
  const DEFAULT_SETTINGS = {
    name: "NAMA USAHA",
    address: "Alamat usaha",
    phone: "",
    footer: "Terima kasih telah berbelanja.",
    logoData: "",
    signatureData: ""
  };
  const CATEGORIES = [
    "Belanja & Kebutuhan Rumah", "Makanan & Minuman", "Perdagangan", "Jasa & Layanan",
    "Pendidikan", "Transportasi", "Kesehatan", "Lainnya"
  ];
  const state = {
    mode: "local", bridgeReady: false, bridgeOrigin: "", bridgeFailure: "",
    bridgeApiVersion: 0, iframeLoaded: false, bridgePort: null, bridgeNonce: "",
    pending: new Map(), requestSeq: 0, reservation: null, savedTx: null,
    items: [], transactions: [], settings: {...DEFAULT_SETTINGS}, editingTx: null,
    syncBusy: false, lastSyncAt: null, pendingCloudTransactions: new Map(), reconnectBusy: false,
    signatureMode: "draw", signatureHasInk: false, activeModalTx: null
  };

  const money = value => new Intl.NumberFormat("id-ID", {style:"currency", currency:"IDR", maximumFractionDigits:0}).format(Number(value)||0);
  const number = value => Number(value)||0;
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const normalize = value => String(value ?? "").toLocaleLowerCase("id-ID").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

  function dateParts() {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Jakarta", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hour12:false}).formatToParts(now);
    const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
    const midday = new Date(`${p.year}-${p.month}-${p.day}T12:00:00+07:00`);
    return {
      date: `${p.day}/${p.month}/${p.year}`,
      time: `${p.hour}:${p.minute}:${p.second}`,
      day: new Intl.DateTimeFormat("id-ID", {weekday:"long", timeZone:"Asia/Jakarta"}).format(midday),
      key: `${p.year}${p.month}${p.day}`
    };
  }
  function toast(message) {
    const el = $("toast"); el.textContent = message; el.classList.add("show");
    clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => el.classList.remove("show"), 2800);
  }
  function showMessage(id, text, type="ok") {
    const el = $(id); el.textContent = text; el.className = `inline-message ${type}`;
    el.classList.remove("hidden");
  }
  function hideMessage(id) { $(id).classList.add("hidden"); }
  function setStorageStatus(label, sub, online=false) {
    $("storageLabel").textContent = label; $("storageSub").textContent = sub;
    $("storageDot").classList.toggle("online", online);
  }
  function setNotice(text) {
    const el = $("globalNotice");
    if (!text) { el.classList.add("hidden"); el.textContent = ""; return; }
    el.innerHTML = text; el.classList.remove("hidden");
  }

  function readLocal() {
    try {
      const saved = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}");
      state.transactions = hydrateTransactions(Array.isArray(saved.transactions) ? saved.transactions : []);
      state.settings = {...DEFAULT_SETTINGS, ...(saved.settings || {})};
      state.sequence = saved.sequence || {};
    } catch (_) {
      state.transactions = []; state.settings = {...DEFAULT_SETTINGS}; state.sequence = {};
    }
  }
  function writeLocal() {
    localStorage.setItem(LOCAL_KEY, JSON.stringify({transactions:state.transactions, settings:state.settings, sequence:state.sequence || {}}));
  }
  function isConfigured() {
    const url = window.NOTA_CONFIG?.APPS_SCRIPT_URL || "";
    return Boolean(url && !url.includes("PASTE_") && /^https:\/\//i.test(url));
  }
  function trustedBridgeOrigin(origin) {
    try {
      const host = new URL(origin).hostname.toLowerCase();
      return host === "script.google.com" || host === "googleusercontent.com" || host.endsWith(".googleusercontent.com");
    } catch (_) { return false; }
  }
  function makeNonce() {
    const bytes = new Uint8Array(24);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }
  function resolveBridgeResponse(data) {
    if (!data || data.channel !== "NOTA_DIGITAL" || data.version !== 1 || data.type !== "RESPONSE" || typeof data.id !== "string") return;
    const pending = state.pending.get(data.id);
    if (!pending) return;
    clearTimeout(pending.timeout); state.pending.delete(data.id);
    data.ok ? pending.resolve(data.data) : pending.reject(new Error(data.error || "Permintaan ke server gagal."));
  }
  function bridgeCall(action, payload={}) {
    return new Promise((resolve, reject) => {
      if (!state.bridgeReady || !state.bridgePort) return reject(new Error("Kanal aman Bridge Google Apps Script belum siap."));
      const id = `req-${++state.requestSeq}-${Date.now()}`;
      const timeout = setTimeout(() => {
        state.pending.delete(id);
        if (state.bridgePort) {
          state.bridgeFailure = `Bridge timeout pada operasi ${action}. Aplikasi akan menyambung ulang otomatis.`;
          state.bridgeReady = false;
        }
        reject(new Error(`Server tidak membalas operasi ${action}. Aplikasi akan mencoba menyambung ulang otomatis.`));
      }, window.NOTA_CONFIG?.BRIDGE_TIMEOUT_MS || 20000);
      state.pending.set(id, {resolve, reject, timeout});
      try {
        state.bridgePort.postMessage({channel:"NOTA_DIGITAL", version:1, type:"REQUEST", id, action, payload});
      } catch (error) {
        clearTimeout(timeout); state.pending.delete(id); reject(error);
      }
    });
  }
  window.addEventListener("message", event => {
    // Apps Script HTML Service menempatkan HTML pengguna di frame bertingkat.
    // Karena itu event.source tidak dibandingkan dengan iframe.contentWindow.
    // Nonce acak per sesi dan origin Google yang tervalidasi menjadi pengaman handshake.
    if (!trustedBridgeOrigin(event.origin)) return;
    const data = event.data;
    if (!data || data.channel !== "NOTA_DIGITAL" || data.version !== 1 || data.type !== "READY") return;
    if (data.nonce !== state.bridgeNonce || !event.ports || !event.ports[0]) return;
    if (state.bridgePort) {
      try { state.bridgePort.close(); } catch (_) {}
    }
    state.bridgePort = event.ports[0];
    state.bridgePort.onmessage = messageEvent => resolveBridgeResponse(messageEvent.data);
    state.bridgePort.onmessageerror = () => {
      state.bridgeFailure = "Kanal komunikasi Bridge terputus. Aplikasi akan menyambung ulang otomatis.";
      state.bridgeReady = false;
    };
    if (state.bridgePort.start) state.bridgePort.start();
    state.bridgeOrigin = event.origin;
    state.bridgeApiVersion = Number(data.apiVersion) || 0;
    state.bridgeReady = true;
  });

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function waitForBridge(timeoutMs=16000) {
    const started = Date.now();
    while (!state.bridgeReady && Date.now() - started < timeoutMs) {
      if (state.bridgeFailure) throw new Error(state.bridgeFailure);
      await delay(150);
    }
    if (state.bridgeFailure) throw new Error(state.bridgeFailure);
    if (!state.bridgeReady) throw new Error("Bridge belum membalas handshake. Aplikasi akan mencoba menyambung kembali secara otomatis.");
  }

  async function connectBridgeOnce() {
    const frame = $("gasBridge");
    state.bridgeReady = false; state.bridgeOrigin = ""; state.bridgeFailure = ""; state.bridgeApiVersion = 0;
    if (state.bridgePort) { try { state.bridgePort.close(); } catch (_) {} state.bridgePort = null; }
    state.bridgeNonce = makeNonce();
    const bridgeUrl = new URL(window.NOTA_CONFIG.APPS_SCRIPT_URL);
    bridgeUrl.searchParams.set("bridgeNonce", state.bridgeNonce);
    bridgeUrl.searchParams.set("_nd", String(Date.now()));
    const loadPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); frame.removeEventListener("load", onLoad); fn(value); };
      const onLoad = () => { state.iframeLoaded = true; finish(resolve); };
      const timer = setTimeout(() => finish(reject, new Error("Web App tidak selesai dimuat. Periksa deployment Apps Script.")), 16000);
      frame.addEventListener("load", onLoad, {once:true});
      frame.src = bridgeUrl.toString();
    });
    await loadPromise;
    await waitForBridge(16000);
    if (state.bridgeApiVersion !== Number(window.NOTA_CONFIG?.API_VERSION || 4)) {
      throw new Error(`Versi Bridge tidak cocok. Frontend meminta API ${window.NOTA_CONFIG?.API_VERSION || 4}, server menjawab API ${state.bridgeApiVersion || "tidak diketahui"}.`);
    }
    const health = await bridgeCall("ping");
    if (!health || Number(health.apiVersion) !== Number(window.NOTA_CONFIG?.API_VERSION || 4)) {
      throw new Error("Backend dan frontend belum memakai versi API yang sama. Perbarui Code.gs dan deploy New version.");
    }
    return health;
  }

  async function initStorage() {
    readLocal();
    if (!isConfigured()) {
      state.mode = "local";
      setStorageStatus("Penyimpanan lokal", "Data tersimpan di perangkat ini", false);
      setNotice("<strong>Mode lokal aktif.</strong> URL Web App belum dikonfigurasi.");
      return;
    }
    setStorageStatus("Menghubungkan…", "Menghubungkan otomatis ke Google Sheets", false);
    setNotice("");
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const health = await connectBridgeOnce();
        state.mode = "cloud";
        setStorageStatus("Google Sheets aktif", `Terhubung · ${health.spreadsheetName || "Database cloud"}`, true);
        // Kegagalan membaca salah satu bagian tidak boleh mengubah koneksi yang sudah aktif menjadi mode lokal.
        try {
          const settings = await bridgeCall("getSettings");
          state.settings = {...DEFAULT_SETTINGS, ...(settings || {})};
        } catch (error) {
          console.warn("Gagal membaca identitas usaha:", error);
        }
        try {
          await refreshTransactions({silent:true});
          setNotice("");
        } catch (error) {
          setStorageStatus("Google Sheets aktif", "Terhubung · sinkronisasi data akan dicoba ulang otomatis", true);
          setNotice(`<strong>Database terhubung, tetapi pembacaan riwayat tertunda.</strong> ${escapeHtml(error.message)} Aplikasi akan mencoba lagi otomatis.`);
        }
        return;
      } catch (error) {
        lastError = error;
        state.mode = "local";
        state.bridgeReady = false;
        if (state.bridgePort) { try { state.bridgePort.close(); } catch (_) {} state.bridgePort = null; }
        if (attempt < 3) await delay(attempt * 900);
      }
    }
    state.mode = "local";
    setStorageStatus("Mode lokal sementara", "Koneksi cloud belum berhasil", false);
    const url = escapeHtml(window.NOTA_CONFIG.APPS_SCRIPT_URL);
    setNotice(`<strong>Google Sheets belum terhubung.</strong> ${escapeHtml(lastError?.message || "Koneksi gagal")}. Aplikasi sudah mencoba menyambung 3 kali. <a href="${url}" target="_blank" rel="noopener">Periksa Web App</a>. Muat ulang halaman setelah memperbaiki konfigurasi.`);
  }

  function detectCategory(items, notes="") {
    const text = normalize([...items.map(x => x.name || ""), notes].join(" "));
    const rules = [
      ["Makanan & Minuman", ["makanan","minuman","nasi","kopi","teh","roti","kue","catering","katering","snack","jajanan","ayam geprek","bakso","mie","mi ayam","jus","es teh","susu"]],
      ["Pendidikan", ["sekolah","buku","kursus","les ","spp","pelatihan","kelas","alat tulis","fotokopi","fotocopy","modul","pendidikan"]],
      ["Kesehatan", ["obat","klinik","dokter","apotek","vitamin","medical","kesehatan","perawatan medis"]],
      ["Transportasi", ["bensin","bbm","parkir","transport","tiket","travel","ojek","taksi","tol ","kendaraan","servis motor","service motor"]],
      ["Jasa & Layanan", ["jasa","service","servis","perbaikan","konsultasi","desain","instalasi","laundry","salon","ongkir","biaya jasa","maintenance","sewa"]],
      ["Belanja & Kebutuhan Rumah", ["sembako","beras","minyak goreng","sabun","deterjen","gas elpiji","sayur","bahan pokok","alat dapur","perabot","furniture","kebutuhan rumah","pembersih","gula","telur"]],
      ["Perdagangan", ["produk","barang","jual","toko","grosir","ecer","reseller","stok","dagangan","kaos","baju","sepatu","aksesoris","aksesori"]]
    ];
    for (const [category, words] of rules) if (words.some(word => text.includes(normalize(word)))) return category;
    return "Lainnya";
  }
  function calculate() {
    const subtotal = state.items.reduce((sum, item) => sum + number(item.qty) * number(item.price), 0);
    const discount = number($("discount").value), extra = number($("extra").value), taxRate = number($("tax").value);
    const tax = Math.max(0, subtotal - discount + extra) * taxRate / 100;
    const total = Math.max(0, subtotal - discount + extra + tax), paid = number($("paid").value);
    return {subtotal, discount, extra, tax, total, paid, remaining:Math.max(0,total-paid), status:paid <= 0 ? "Belum Dibayar" : paid < total ? "Dibayar Sebagian" : "Lunas"};
  }
  function paperWidth() {
    const val = $("paper").value;
    return val === "custom" ? Math.max(40, Math.min(200, number($("customWidth").value) || 80)) : number(val) || 80;
  }
  function currentFormData() {
    const date = state.editingTx ? {date:state.editingTx.tanggal, time:state.editingTx.waktu} : dateParts(), detected = detectCategory(state.items, $("notes").value);
    const selected = $("categorySelect").value;
    const totals = calculate();
    return {
      ...totals,
      nomor_nota: state.editingTx?.nomor_nota || state.reservation?.nomor_nota || "NOTA-DRAFT",
      tanggal: date.date, waktu: date.time,
      nama_pelanggan: $("customer").value.trim(), nomor_wa: $("phone").value.trim(),
      alamat: $("address").value.trim(), nama_kasir: $("cashier").value.trim(),
      items: state.items.map(x => ({name:x.name || "", qty:number(x.qty), price:number(x.price)})),
      metode_pembayaran: $("paymentMethod").value, catatan: $("notes").value.trim(),
      kategori: selected === "auto" ? detected : selected, kategori_otomatis: detected,
      ukuran_nota: paperWidth(), settings: state.settings
    };
  }
  function buildReceiptHTML(data) {
    const settings = data.settings || state.settings;
    const width = Math.max(40, Math.min(200, number(data.ukuran_nota) || 80));
    const logo = settings.logoData ? `<img class="receipt-logo" src="${escapeHtml(settings.logoData)}" alt="Logo usaha">` : `<div class="receipt-logo-placeholder">${escapeHtml((settings.name || "ND").trim().slice(0,2).toUpperCase())}</div>`;
    const items = (data.items || []).map(item => `<tr><td>${escapeHtml(item.name || "Item")}</td><td>${escapeHtml(item.qty ?? 0)}</td><td>${escapeHtml(money(number(item.qty) * number(item.price)))}</td></tr>`).join("");
    const subtotal = number(data.subtotal), discount = number(data.discount ?? data.diskon), extra = number(data.extra ?? data.biaya_tambahan), tax = number(data.tax ?? data.pajak), total = number(data.total), paid = number(data.paid ?? data.total_dibayar), remaining = number(data.remaining ?? data.sisa_pembayaran);
    const status = data.status || data.status_pembayaran || (paid <= 0 ? "Belum Dibayar" : paid < total ? "Dibayar Sebagian" : "Lunas");
    const address = [settings.address, settings.phone].filter(Boolean).join("\n");
    const signature = settings.signatureData ? `<div class="receipt-signature">Hormat kami<img src="${escapeHtml(settings.signatureData)}" alt="Tanda tangan"><span>${escapeHtml(settings.name || "")}</span></div>` : "";
    return `<article class="receipt" style="width:${width}mm;--paper-width:${width}mm">
      <div class="receipt-brand">${logo}<h2>${escapeHtml(settings.name || "NAMA USAHA")}</h2><p>${escapeHtml(address || "")}</p></div>
      <div class="receipt-rule"></div>
      <div class="receipt-meta">
        <div><span>NO. NOTA</span><strong>${escapeHtml(data.nomor_nota || "-")}</strong></div>
        <div><span>TANGGAL</span><strong>${escapeHtml(data.tanggal || "-")}</strong></div>
        <div><span>WAKTU</span><strong>${escapeHtml(data.waktu || "-")}</strong></div>
        <div><span>PELANGGAN</span><strong>${escapeHtml(data.nama_pelanggan || "-")}</strong></div>
        <div><span>KASIR</span><strong>${escapeHtml(data.nama_kasir || "-")}</strong></div>
        <div><span>KATEGORI</span><strong>${escapeHtml(data.kategori || data.kategori_otomatis || "Lainnya")}</strong></div>
      </div>
      <div class="receipt-rule"></div>
      <table class="receipt-table"><thead><tr><th>DESKRIPSI</th><th>QTY</th><th>JUMLAH</th></tr></thead><tbody>${items || `<tr><td colspan="3">Belum ada item</td></tr>`}</tbody></table>
      <div class="receipt-rule"></div>
      <div class="receipt-summary">
        <div><span>Subtotal</span><strong>${escapeHtml(money(subtotal))}</strong></div>
        <div><span>Diskon</span><strong>${escapeHtml(money(discount))}</strong></div>
        <div><span>Biaya tambahan</span><strong>${escapeHtml(money(extra))}</strong></div>
        <div><span>Pajak</span><strong>${escapeHtml(money(tax))}</strong></div>
        <div class="grand"><span>TOTAL</span><strong>${escapeHtml(money(total))}</strong></div>
        <div><span>Dibayar</span><strong>${escapeHtml(money(paid))}</strong></div>
        <div><span>Sisa</span><strong>${escapeHtml(money(remaining))}</strong></div>
        <div><span>Status</span><strong>${escapeHtml(status)}</strong></div>
        <div><span>Metode</span><strong>${escapeHtml(data.metode_pembayaran || "Tunai")}</strong></div>
      </div>
      ${data.catatan ? `<div class="receipt-rule"></div><div class="receipt-note">Catatan: ${escapeHtml(data.catatan)}</div>` : ""}
      ${signature}<div class="receipt-footer">${escapeHtml(settings.footer || "Terima kasih.")}</div>
    </article>`;
  }
  function renderReceipt() {
    const data = state.savedTx || currentFormData();
    $("receiptPreview").innerHTML = buildReceiptHTML(data);
  }
  function renderForm() {
    const date = dateParts();
    if (!state.savedTx && !state.editingTx) {
      $("dateText").value = `${date.day}, ${date.date}`;
      $("timeText").value = `${date.time} WIB`;
    }
    $("invoiceNo").value = state.editingTx?.nomor_nota || state.savedTx?.nomor_nota || state.reservation?.nomor_nota || "Menunggu nomor nota";
    const detected = detectCategory(state.items, $("notes").value);
    $("detectedCategory").textContent = `Kategori: ${detected}`;
    renderReceipt();
  }
  function addItem(item={name:"", qty:1, price:0}) {
    state.items.push({...item});
    rebuildItems();
  }
  function rebuildItems() {
    const wrap = $("items"); wrap.innerHTML = "";
    state.items.forEach((item, index) => {
      const row = document.createElement("div"); row.className = "item-row";
      row.innerHTML = `<input aria-label="Nama barang atau jasa" placeholder="Nama barang / jasa" data-k="name"><input aria-label="Kuantitas" type="number" min="0" step="0.01" data-k="qty" inputmode="decimal"><input aria-label="Harga satuan" type="number" min="0" data-k="price" inputmode="numeric"><button class="remove-item" type="button" aria-label="Hapus baris">×</button>`;
      row.querySelector('[data-k="name"]').value = item.name || "";
      row.querySelector('[data-k="qty"]').value = item.qty ?? 1;
      row.querySelector('[data-k="price"]').value = item.price ?? 0;
      row.querySelectorAll("input").forEach(input => input.addEventListener("input", () => {
        const key = input.dataset.k; state.items[index][key] = key === "name" ? input.value : number(input.value); renderForm();
      }));
      row.querySelector("button").addEventListener("click", () => {
        state.items.splice(index, 1); if (!state.items.length) state.items.push({name:"",qty:1,price:0}); rebuildItems(); renderForm();
      });
      wrap.append(row);
    });
  }
  function localReservation() {
    const date = dateParts(); state.sequence = state.sequence || {};
    const next = (number(state.sequence[date.key]) || 0) + 1; state.sequence[date.key] = next; writeLocal();
    return {reservation_id:`local-${date.key}-${next}`, nomor_nota:`NOTA-${date.key}-${String(next).padStart(3,"0")}`};
  }
  async function newReservation() {
    state.savedTx = null;
    try {
      state.reservation = state.mode === "cloud" ? await bridgeCall("reserveNumber") : localReservation();
      $("saveBtn").disabled = false; $("saveBtn").innerHTML = 'Simpan transaksi <span>→</span>';
      hideMessage("formMessage"); renderForm();
    } catch (error) {
      showMessage("formMessage", `Nomor nota belum tersedia: ${error.message}`, "error");
    }
  }
  function resetForm() {
    state.savedTx = null; state.editingTx = null; state.items = [{name:"",qty:1,price:0}];
    $("resetFormBtn").textContent = "↻ Nota Baru"; $("saveBtn").innerHTML = 'Simpan transaksi <span>→</span>';
    $("createTitle").textContent = "Buat nota digital"; $("createSubtitle").textContent = "Isi rincian transaksi. Pratinjau nota akan diperbarui secara otomatis.";
    ["customer","phone","address","notes"].forEach(id => $(id).value = "");
    $("cashier").value = ""; $("discount").value = 0; $("extra").value = 0; $("tax").value = 0; $("paid").value = 0;
    $("paymentMethod").value = "Tunai"; $("categorySelect").value = "auto"; $("paper").value = "80"; $("customWidth").value = 80;
    $("customWrap").classList.add("hidden"); rebuildItems(); newReservation();
  }
  function upsertTransaction(tx, previousId="") {
    const id = String(tx.transaction_id || "");
    const oldId = String(previousId || "");
    const next = (state.transactions || []).filter(existing => {
      const existingId = String(existing.transaction_id || "");
      return existingId !== id && (!oldId || existingId !== oldId);
    });
    next.unshift(tx);
    state.transactions = next;
    if (state.mode === "cloud" && id) state.pendingCloudTransactions.set(id, tx);
    if (state.mode === "local") writeLocal();
    renderDashboard(); renderHistory();
  }

  function formDataToTransaction(data, result, existing=null) {
    return {
      ...existing, ...data,
      transaction_id: result?.transaction_id || existing?.transaction_id || `local-tx-${Date.now()}`,
      nomor_nota: existing?.nomor_nota || result?.nomor_nota || data.nomor_nota,
      tanggal: existing?.tanggal || result?.tanggal || data.tanggal,
      waktu: existing?.waktu || result?.waktu || data.waktu,
      timestamp: existing?.timestamp || result?.timestamp || new Date().toISOString(),
      total_dibayar: number(data.paid), sisa_pembayaran: number(data.remaining),
      status_pembayaran: data.status || "Belum Dibayar",
      diskon: number(data.discount), biaya_tambahan: number(data.extra), pajak: number(data.tax),
      status_transaksi: existing?.status_transaksi || "AKTIF",
      items: Array.isArray(data.items) ? data.items : []
    };
  }

  async function saveTransaction() {
    const editing = state.editingTx;
    if (!editing && state.savedTx) { toast("Transaksi ini sudah tersimpan."); return; }
    if (!editing && !state.reservation) { showMessage("formMessage", "Nomor nota belum tersedia. Tunggu koneksi dan coba nota baru.", "error"); return; }
    if (!$("customer").value.trim()) { showMessage("formMessage", "Nama pelanggan wajib diisi.", "error"); $("customer").focus(); return; }
    if (!state.items.some(item => String(item.name || "").trim())) { showMessage("formMessage", "Tambahkan minimal satu barang atau jasa.", "error"); return; }
    const data = currentFormData();
    if (data.total < 0 || data.paid < 0) { showMessage("formMessage", "Nilai transaksi tidak valid.", "error"); return; }
    if (state.mode === "cloud" && !state.bridgeReady) {
      showMessage("formMessage", "Koneksi Google Sheets terputus. Tunggu aplikasi menyambung kembali sebelum menyimpan.", "error");
      return;
    }
    const payload = {
      transaction_id: editing?.transaction_id || "",
      reservation_id: state.reservation?.reservation_id || "", nomor_nota: data.nomor_nota,
      nama_pelanggan: data.nama_pelanggan, nomor_wa: data.nomor_wa, alamat: data.alamat,
      nama_kasir: data.nama_kasir, items: data.items, subtotal: data.subtotal,
      discount: data.discount, extra: data.extra, tax: data.tax, total: data.total, paid: data.paid,
      metode_pembayaran: data.metode_pembayaran, catatan: data.catatan, ukuran_nota: data.ukuran_nota,
      kategori: data.kategori, kategori_otomatis: data.kategori_otomatis
    };
    $("saveBtn").disabled = true;
    $("saveBtn").textContent = editing ? "Menyimpan perubahan…" : "Menyimpan…";
    try {
      let result = null;
      if (state.mode === "cloud") {
        result = await bridgeCall(editing ? "updateTransaction" : "saveTransaction", payload);
      } else if (!editing) {
        result = {transaction_id:`local-tx-${Date.now()}`, nomor_nota:data.nomor_nota, tanggal:data.tanggal, waktu:data.waktu, timestamp:new Date().toISOString()};
      }

      const saved = formDataToTransaction(data, result, editing);
      state.savedTx = saved;
      if (editing) state.editingTx = null;
      // Tampilkan hasil simpan segera setelah server mengonfirmasi. Jangan gagalkan UI
      // hanya karena permintaan baca ulang (getTransactions) terlambat atau gagal.
      upsertTransaction(saved, editing?.transaction_id || "");
      $("dateText").value = saved.tanggal;
      $("timeText").value = `${saved.waktu} WIB`;
      $("resetFormBtn").textContent = "↻ Nota Baru";
      $("createTitle").textContent = "Buat nota digital";
      $("createSubtitle").textContent = "Isi rincian transaksi. Pratinjau nota akan diperbarui secara otomatis.";
      $("saveBtn").textContent = editing ? "Perubahan tersimpan ✓" : "Transaksi tersimpan ✓";
      showMessage("formMessage", `${editing ? "Perubahan nota" : "Transaksi"} ${saved.nomor_nota} berhasil disimpan${state.mode === "cloud" ? " ke Google Sheets" : " di perangkat ini"}.`, "ok");
      renderForm();
      if (editing) navigate("history");
      toast(editing ? "Nota berhasil diperbarui." : "Transaksi berhasil disimpan.");

      if (state.mode === "cloud") {
        try {
          await refreshTransactions({silent:true});
          setNotice("");
        } catch (syncError) {
          showMessage("formMessage", `Transaksi sudah tersimpan di Google Sheets dan ditampilkan di aplikasi. Sinkronisasi daftar akan dicoba ulang otomatis. Detail: ${syncError.message}`, "ok");
        }
      }
    } catch (error) {
      showMessage("formMessage", `${editing ? "Gagal memperbarui nota" : "Gagal menyimpan transaksi"}: ${error.message}`, "error");
      $("saveBtn").innerHTML = editing ? 'Simpan perubahan <span>→</span>' : 'Simpan transaksi <span>→</span>';
    } finally { $("saveBtn").disabled = false; }
  }

  function hydrateTransactions(list) {
    if (!Array.isArray(list)) throw new Error("Respons getTransactions bukan berupa daftar transaksi. Perbarui backend Code.gs.");
    return list.map(tx => {
      let items = tx.items;
      if (typeof items === "string") { try { items = JSON.parse(items); } catch (_) { items = []; } }
      const automatic = tx.kategori_otomatis || detectCategory(items || [], tx.catatan || "");
      const paid = number(tx.total_dibayar ?? tx.paid);
      const remaining = number(tx.sisa_pembayaran ?? tx.remaining);
      return {
        ...tx,
        transaction_id:String(tx.transaction_id || (tx.nomor_nota ? `legacy:${tx.nomor_nota}` : "")),
        items:Array.isArray(items) ? items : [],
        total:number(tx.total), total_dibayar:paid, paid,
        sisa_pembayaran:remaining, remaining,
        status_pembayaran:tx.status_pembayaran || tx.status || (paid <= 0 ? "Belum Dibayar" : remaining > 0 ? "Dibayar Sebagian" : "Lunas"),
        kategori:tx.kategori || automatic, kategori_otomatis:automatic
      };
    }).filter(tx => tx.transaction_id);
  }

  async function refreshTransactions(options={}) {
    if (state.mode !== "cloud") return state.transactions;
    if (state.syncBusy) return state.transactions;
    state.syncBusy = true;
    const syncButton = $("syncNowBtn");
    if (syncButton) { syncButton.disabled = true; syncButton.textContent = "Menyinkronkan…"; }
    try {
      let response, lastError;
      for (let attempt=1; attempt<=3; attempt++) {
        try { response = await bridgeCall("getTransactions", {limit:500}); break; }
        catch (error) { lastError = error; if (attempt < 3) await delay(attempt * 700); }
      }
      if (!Array.isArray(response)) throw lastError || new Error("Server tidak mengembalikan daftar transaksi.");
      let remote = hydrateTransactions(response);
      const remoteIds = new Set(remote.map(tx => String(tx.transaction_id)));
      for (const [id, pendingTx] of state.pendingCloudTransactions.entries()) {
        if (remoteIds.has(String(id))) state.pendingCloudTransactions.delete(id);
        else remote.unshift(pendingTx);
      }
      const unique = new Map();
      remote.forEach(tx => { if (!unique.has(String(tx.transaction_id))) unique.set(String(tx.transaction_id), tx); });
      state.transactions = Array.from(unique.values()).sort((a,b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
      state.lastSyncAt = new Date();
      renderDashboard(); renderHistory();
      setStorageStatus("Google Sheets aktif", `Sinkronisasi terakhir ${state.lastSyncAt.toLocaleTimeString("id-ID", {hour:"2-digit",minute:"2-digit"})}`, true);
      const syncText = $("syncStatusText"); if (syncText) syncText.textContent = `Tersinkron otomatis · ${state.lastSyncAt.toLocaleTimeString("id-ID", {hour:"2-digit",minute:"2-digit"})}`;
      if (!options.keepNotice) setNotice("");
      return state.transactions;
    } catch (error) {
      setStorageStatus("Google Sheets aktif", "Koneksi aktif · pembaruan data tertunda", true);
      const syncText = $("syncStatusText"); if (syncText) syncText.textContent = "Sinkronisasi tertunda · akan dicoba ulang";
      if (!options.silent) setNotice(`<strong>Google Sheets terhubung, tetapi riwayat belum dapat diperbarui.</strong> ${escapeHtml(error.message)}. Data yang sudah tersimpan tetap ditampilkan; aplikasi akan mencoba lagi otomatis.`);
      throw error;
    } finally {
      state.syncBusy = false;
      if (syncButton) { syncButton.disabled = false; syncButton.textContent = "↻ Sinkronkan"; }
    }
  }

  async function attemptAutoReconnect() {
    if ((state.mode === "cloud" && state.bridgeReady) || !isConfigured() || state.reconnectBusy || document.visibilityState !== "visible") return;
    state.reconnectBusy = true;
    try {
      const health = await connectBridgeOnce();
      state.mode = "cloud";
      setStorageStatus("Google Sheets aktif", `Terhubung · ${health.spreadsheetName || "Database cloud"}`, true);
      try {
        const settings = await bridgeCall("getSettings");
        state.settings = {...DEFAULT_SETTINGS, ...(settings || {})};
        loadIdentityForm();
      } catch (error) { console.warn("Identitas usaha belum tersinkron:", error); }
      try { await refreshTransactions({silent:true}); }
      catch (error) { console.warn("Riwayat cloud belum tersinkron:", error); }
      // Ganti nomor nota lokal dengan reservasi cloud untuk transaksi berikutnya,
      // tanpa menghapus data yang sedang diketik pada formulir.
      await newReservation();
      setNotice("");
      toast("Koneksi Google Sheets pulih dan sinkronisasi otomatis aktif.");
    } catch (error) {
      console.warn("Percobaan sambung ulang otomatis belum berhasil:", error);
    } finally { state.reconnectBusy = false; }
  }

  function scheduleAutoSync() {
    if (document.visibilityState !== "visible") return;
    if (state.mode === "cloud" && state.bridgeReady) {
      refreshTransactions({silent:true}).catch(error => {
        console.warn("Sinkronisasi otomatis tertunda:", error);
        if (!state.bridgeReady) attemptAutoReconnect();
      });
    } else {
      attemptAutoReconnect();
    }
  }

  function statusClass(status) {
    if (status === "Lunas") return "lunas";
    if (status === "Dibayar Sebagian") return "partial";
    return "unpaid";
  }
  function transactionRows(list, includeCategory=true) {
    return list.map(tx => `<tr>
      <td><div class="table-main"><strong>${escapeHtml(tx.nomor_nota || "-")}</strong><small>${escapeHtml(tx.tanggal || "")} · ${escapeHtml(tx.waktu || "")}</small></div></td>
      <td><div class="table-main"><strong>${escapeHtml(tx.nama_pelanggan || "-")}</strong><small>${escapeHtml(tx.nomor_wa || "")}</small></div></td>
      ${includeCategory ? `<td><span class="category-pill">${escapeHtml(tx.kategori || tx.kategori_otomatis || "Lainnya")}</span></td>` : ""}
      <td class="money-cell">${escapeHtml(money(tx.total))}</td>
      <td><span class="status-pill ${statusClass(tx.status_pembayaran || tx.status)}">${escapeHtml(tx.status_pembayaran || tx.status || "Belum Dibayar")}</span></td>
      <td><div class="row-actions"><button class="row-action" data-view-tx="${escapeHtml(tx.transaction_id)}">Lihat ↗</button><button class="row-action row-action-edit" data-edit-tx="${escapeHtml(tx.transaction_id)}">Edit ✎</button></div></td>
    </tr>`).join("");
  }
  function renderDashboard() {
    const txs = state.transactions || [], today = dateParts().date;
    const revenue = txs.reduce((sum, tx) => sum + number(tx.total), 0);
    const outstanding = txs.reduce((sum, tx) => sum + number(tx.sisa_pembayaran ?? tx.remaining), 0);
    $("statRevenue").textContent = money(revenue); $("statCount").textContent = txs.length.toLocaleString("id-ID");
    $("statOutstanding").textContent = money(outstanding); $("statToday").textContent = txs.filter(tx => tx.tanggal === today).length.toLocaleString("id-ID");
    const counts = {};
    txs.forEach(tx => { const category = tx.kategori || tx.kategori_otomatis || "Lainnya"; counts[category] = (counts[category] || 0) + 1; });
    const entries = Object.entries(counts).sort((a,b) => b[1]-a[1]);
    const max = Math.max(1, ...entries.map(x => x[1]));
    $("categoryBreakdown").innerHTML = entries.length ? entries.map(([name,count]) => `<div class="category-line"><span class="cat-name">${escapeHtml(name)}</span><div class="category-track"><div class="category-fill" style="width:${Math.max(4,count/max*100)}%"></div></div><strong>${count}</strong></div>`).join("") : `<div class="empty-inline">Belum ada transaksi untuk dianalisis.</div>`;
    const recent = txs.slice().sort((a,b) => String(b.timestamp || "").localeCompare(String(a.timestamp || ""))).slice(0,5);
    $("dashboardRecent").innerHTML = recent.length ? `<table class="data-table"><thead><tr><th>NO. NOTA</th><th>PELANGGAN</th><th>KATEGORI</th><th>TOTAL</th><th>STATUS</th><th></th></tr></thead><tbody>${transactionRows(recent,true)}</tbody></table>` : `<div class="empty-state"><span class="empty-icon">▤</span><strong>Belum ada transaksi</strong><p>Nota yang Anda simpan akan muncul di sini.</p><button class="btn btn-primary" data-go="create">Buat nota pertama</button></div>`;
  }
  function searchableText(tx) {
    const itemNames = (tx.items || []).map(item => item.name || "").join(" ");
    return normalize([tx.nomor_nota, tx.nama_pelanggan, tx.nomor_wa, tx.alamat, tx.nama_kasir, tx.catatan, tx.kategori, tx.kategori_otomatis, tx.metode_pembayaran, tx.status_pembayaran, itemNames].join(" "));
  }
  function renderHistory() {
    const query = normalize($("historySearch").value), category = $("historyCategory").value, status = $("historyStatus").value;
    const sorted = (state.transactions || []).slice().sort((a,b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
    const filtered = sorted.filter(tx => (!query || searchableText(tx).includes(query)) && (!category || (tx.kategori || tx.kategori_otomatis || "Lainnya") === category) && (!status || (tx.status_pembayaran || tx.status) === status));
    $("historyCount").textContent = `${filtered.length} dari ${state.transactions.length} transaksi`;
    $("historyResults").innerHTML = filtered.length ? `<table class="data-table"><thead><tr><th>NO. NOTA</th><th>PELANGGAN</th><th>KATEGORI</th><th>TOTAL</th><th>STATUS</th><th></th></tr></thead><tbody>${transactionRows(filtered,true)}</tbody></table>` : `<div class="empty-state"><span class="empty-icon">⌕</span><strong>${state.transactions.length ? "Transaksi tidak ditemukan" : "Belum ada riwayat nota"}</strong><p>${state.transactions.length ? "Coba kata kunci atau filter yang berbeda." : "Transaksi yang sudah disimpan akan muncul di sini."}</p></div>`;
  }
  function findTransaction(id) { return state.transactions.find(tx => String(tx.transaction_id) === String(id)); }
  function editTransaction(id) {
    const tx = findTransaction(id); if (!tx) { toast("Nota tidak ditemukan."); return; }
    closeModal();
    state.editingTx = tx; state.savedTx = null;
    state.items = (tx.items || []).map(item => ({name:item.name || "", qty:number(item.qty), price:number(item.price)}));
    if (!state.items.length) state.items = [{name:"",qty:1,price:0}];
    $("invoiceNo").value = tx.nomor_nota || "-";
    $("cashier").value = tx.nama_kasir || "";
    $("dateText").value = tx.tanggal || "";
    $("timeText").value = tx.waktu ? `${tx.waktu} WIB` : "";
    $("customer").value = tx.nama_pelanggan || "";
    $("phone").value = tx.nomor_wa || "";
    $("address").value = tx.alamat || "";
    $("notes").value = tx.catatan || "";
    $("discount").value = number(tx.discount ?? tx.diskon);
    $("extra").value = number(tx.extra ?? tx.biaya_tambahan);
    $("tax").value = number(tx.tax ?? tx.pajak);
    $("paid").value = number(tx.paid ?? tx.total_dibayar);
    $("paymentMethod").value = tx.metode_pembayaran || "Tunai";
    const detected = tx.kategori_otomatis || detectCategory(state.items, tx.catatan || "");
    $("categorySelect").value = tx.kategori && tx.kategori !== detected ? tx.kategori : "auto";
    const width = number(tx.ukuran_nota) || 80;
    const standard = [58,80,85].includes(width);
    $("paper").value = standard ? String(width) : "custom";
    $("customWidth").value = standard ? 80 : width;
    $("customWrap").classList.toggle("hidden", standard);
    $("resetFormBtn").textContent = "Batal edit";
    $("createTitle").textContent = "Edit nota digital"; $("createSubtitle").textContent = "Perbarui rincian transaksi yang tersimpan. Nomor dan tanggal nota tetap dipertahankan.";
    $("saveBtn").disabled = false;
    $("saveBtn").innerHTML = 'Simpan perubahan <span>→</span>';
    hideMessage("formMessage");
    rebuildItems();
    navigate("create");
    renderForm();
  }
  function openTransaction(id) {
    const tx = findTransaction(id); if (!tx) return;
    state.activeModalTx = tx; $("modalTitle").textContent = tx.nomor_nota || "Detail nota";
    $("modalReceipt").innerHTML = buildReceiptHTML({...tx, settings:state.settings, subtotal:tx.subtotal, discount:tx.discount ?? tx.diskon, extra:tx.extra ?? tx.biaya_tambahan, tax:tx.tax ?? tx.pajak, paid:tx.paid ?? tx.total_dibayar, remaining:tx.remaining ?? tx.sisa_pembayaran, status:tx.status_pembayaran || tx.status});
    $("detailModal").classList.remove("hidden");
  }
  function closeModal() { $("detailModal").classList.add("hidden"); state.activeModalTx = null; }

  async function downloadJpg(data, filename) {
    if (!window.htmlToImage) { toast("Fitur JPG belum termuat. Periksa koneksi internet."); return; }
    const holder = document.createElement("div"); holder.style.cssText = "position:fixed;left:-10000px;top:0;background:#fff;z-index:-1";
    holder.innerHTML = buildReceiptHTML({...data, settings:data.settings || state.settings}); document.body.append(holder);
    try {
      const node = holder.querySelector(".receipt");
      const dataUrl = await window.htmlToImage.toJpeg(node, {quality:.96, pixelRatio:3, backgroundColor:"#ffffff", cacheBust:true});
      const link = document.createElement("a"); link.download = `${filename || data.nomor_nota || "nota"}.jpg`; link.href = dataUrl; link.click(); toast("Nota berhasil diunduh sebagai JPG.");
    } catch (error) { toast(`Gagal membuat JPG: ${error.message}`); }
    finally { holder.remove(); }
  }
  function receiptWidthMm(data) {
    return Math.max(40, Math.min(200, number(data.ukuran_nota) || 80));
  }
  function safeFileName(value) {
    return String(value || "nota").replace(/[\\/:*?"<>|]+/g, "-").trim() || "nota";
  }
  async function waitForReceiptAssets(node) {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const images = Array.from(node.querySelectorAll("img"));
    await Promise.all(images.map(img => {
      if (img.decode) return img.decode().catch(() => undefined);
      if (img.complete) return Promise.resolve();
      return new Promise(resolve => { img.onload = resolve; img.onerror = resolve; });
    }));
  }
  async function downloadPdf(data, filename) {
    const width = receiptWidthMm(data);
    const JsPDF = window.jspdf && window.jspdf.jsPDF;
    if (!window.htmlToImage || !window.htmlToImage.toCanvas || !JsPDF) {
      toast("Pustaka PDF belum termuat. Membuka dialog cetak sebagai alternatif.");
      await printData(data);
      return;
    }
    const holder = document.createElement("div");
    holder.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}mm;background:#fff;z-index:-1;overflow:visible;`;
    holder.innerHTML = buildReceiptHTML({...data, settings:data.settings || state.settings});
    document.body.append(holder);
    try {
      const node = holder.querySelector(".receipt");
      await waitForReceiptAssets(node);
      const canvas = await window.htmlToImage.toCanvas(node, {
        backgroundColor: "#ffffff",
        pixelRatio: number(window.NOTA_CONFIG.PDF_PIXEL_RATIO) || 4,
        cacheBust: true
      });
      if (!canvas.width || !canvas.height) throw new Error("Ukuran gambar nota tidak terbaca.");
      const height = Math.max(40, canvas.height / canvas.width * width);
      const pdf = new JsPDF({orientation:"portrait", unit:"mm", format:[width, height], compress:true, precision:16});
      const imageData = canvas.toDataURL("image/png");
      pdf.addImage(imageData, "PNG", 0, 0, width, height, undefined, "FAST");
      pdf.save(`${safeFileName(filename || data.nomor_nota)}.pdf`);
      toast(`PDF berhasil dibuat: ${width} × ${height.toFixed(0)} mm.`);
    } catch (error) {
      console.error("PDF export error:", error);
      toast(`Gagal membuat PDF: ${error.message || "Kesalahan tidak diketahui"}`);
    } finally {
      holder.remove();
    }
  }
  async function printData(data) {
    const width = receiptWidthMm(data);
    const printArea = $("printArea");
    printArea.innerHTML = buildReceiptHTML({...data, settings:data.settings || state.settings});
    printArea.style.cssText = `display:block;position:fixed;left:-10000px;top:0;visibility:hidden;width:${width}mm;background:#fff;`;
    const node = printArea.querySelector(".receipt");
    await waitForReceiptAssets(node);
    const rect = node.getBoundingClientRect();
    const contentHeightMm = rect.height * 25.4 / 96;
    const pageHeightMm = Math.max(60, Math.ceil(contentHeightMm + 2));
    let pageStyle = $("dynamicPrintPageStyle");
    if (!pageStyle) {
      pageStyle = document.createElement("style");
      pageStyle.id = "dynamicPrintPageStyle";
      document.head.append(pageStyle);
    }
    pageStyle.textContent = `@page { size: ${width}mm ${pageHeightMm}mm; margin: 0; }`;
    printArea.removeAttribute("style");
    printArea.style.setProperty("--paper-width", `${width}mm`);
    const cleanup = () => {
      printArea.innerHTML = "";
      printArea.removeAttribute("style");
      pageStyle.textContent = "@page { size: auto; margin: 0; }";
    };
    window.addEventListener("afterprint", cleanup, {once:true});
    window.print();
  }

  function updateIdentityPreview() {
    const logo = $("logoPreview");
    logo.innerHTML = state.settings.logoData ? `<img src="${escapeHtml(state.settings.logoData)}" alt="Logo usaha">` : `<span>LOGO</span>`;
    $("removeLogoBtn").classList.toggle("hidden", !state.settings.logoData);
    const signature = $("signaturePreview");
    signature.innerHTML = state.settings.signatureData ? `<img src="${escapeHtml(state.settings.signatureData)}" alt="Tanda tangan">` : `<span>Belum ada tanda tangan</span>`;
    $("removeSignatureBtn").classList.toggle("hidden", !state.settings.signatureData);
    const sample = {nomor_nota:"NOTA-20261206-001",tanggal:dateParts().date,waktu:"14:30:00",nama_pelanggan:"Pelanggan",nama_kasir:"Kasir",items:[{name:"Contoh produk",qty:1,price:25000}],subtotal:25000,discount:0,extra:0,tax:0,total:25000,paid:25000,remaining:0,status:"Lunas",metode_pembayaran:"Tunai",kategori:"Perdagangan",ukuran_nota:58,settings:state.settings};
    $("identityMiniReceipt").innerHTML = buildReceiptHTML(sample);
  }
  function loadIdentityForm() {
    $("settingName").value = state.settings.name || ""; $("settingAddress").value = state.settings.address || "";
    $("settingPhone").value = state.settings.phone || ""; $("settingFooter").value = state.settings.footer || "";
    updateIdentityPreview();
  }
  function switchSignatureTab(tab) {
    state.signatureMode = tab;
    document.querySelectorAll("[data-sign-tab]").forEach(btn => btn.classList.toggle("active", btn.dataset.signTab === tab));
    $("signatureDrawPanel").classList.toggle("hidden", tab !== "draw");
    $("signatureUploadPanel").classList.toggle("hidden", tab !== "upload");
  }
  function setupSignatureCanvas() {
    const canvas = $("signatureCanvas"), ctx = canvas.getContext("2d");
    ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = "#172033";
    let drawing = false;
    const point = event => { const rect = canvas.getBoundingClientRect(); return {x:(event.clientX-rect.left)*canvas.width/rect.width, y:(event.clientY-rect.top)*canvas.height/rect.height}; };
    canvas.addEventListener("pointerdown", event => { drawing = true; state.signatureHasInk = true; $("canvasHint").classList.add("hidden"); canvas.setPointerCapture(event.pointerId); const p=point(event); ctx.beginPath(); ctx.moveTo(p.x,p.y); });
    canvas.addEventListener("pointermove", event => { if (!drawing) return; const p=point(event); ctx.lineTo(p.x,p.y); ctx.stroke(); });
    const stop = () => { drawing = false; ctx.closePath(); };
    canvas.addEventListener("pointerup", stop); canvas.addEventListener("pointercancel", stop); canvas.addEventListener("pointerleave", stop);
    $("clearSignatureBtn").addEventListener("click", () => { ctx.clearRect(0,0,canvas.width,canvas.height); state.signatureHasInk=false; $("canvasHint").classList.remove("hidden"); state.settings.signatureData=""; updateIdentityPreview(); });
  }
  function fileToCompressedData(file, maxWidth, maxHeight, quality=.78) {
    return new Promise((resolve,reject) => {
      if (!file || !file.type.startsWith("image/")) return reject(new Error("Pilih file gambar PNG, JPG, atau WEBP."));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("File gambar tidak dapat dibaca."));
      reader.onload = () => {
        const img = new Image(); img.onerror = () => reject(new Error("Format gambar tidak didukung."));
        img.onload = () => {
          const scale = Math.min(1, maxWidth/img.width, maxHeight/img.height);
          const canvas = document.createElement("canvas"); canvas.width=Math.max(1,Math.round(img.width*scale)); canvas.height=Math.max(1,Math.round(img.height*scale));
          const ctx=canvas.getContext("2d"); ctx.fillStyle="#ffffff"; ctx.fillRect(0,0,canvas.width,canvas.height); ctx.drawImage(img,0,0,canvas.width,canvas.height);
          resolve(canvas.toDataURL("image/jpeg", quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }
  async function saveIdentity() {
    const next = {
      name:$("settingName").value.trim() || "NAMA USAHA",
      address:$("settingAddress").value.trim(), phone:$("settingPhone").value.trim(),
      footer:$("settingFooter").value.trim() || "Terima kasih telah berbelanja.",
      logoData:state.settings.logoData || "", signatureData:state.settings.signatureData || ""
    };
    if (state.signatureMode === "draw" && state.signatureHasInk) {
      const canvas = $("signatureCanvas"), out = document.createElement("canvas"); out.width=700; out.height=202;
      const ctx=out.getContext("2d"); ctx.fillStyle="#fff"; ctx.fillRect(0,0,out.width,out.height); ctx.drawImage(canvas,0,0,out.width,out.height);
      next.signatureData = out.toDataURL("image/jpeg", .72);
    }
    if (next.logoData.length > 45000 || next.signatureData.length > 45000) { showMessage("identityMessage", "Ukuran logo atau tanda tangan terlalu besar. Unggah gambar yang lebih sederhana.", "error"); return; }
    try {
      if (state.mode === "cloud") await bridgeCall("saveSettings", next);
      state.settings = next;
      if (state.mode === "local") writeLocal();
      updateIdentityPreview(); renderForm(); renderDashboard();
      showMessage("identityMessage", "Identitas usaha berhasil disimpan.", "ok"); toast("Identitas usaha diperbarui.");
    } catch (error) { showMessage("identityMessage", `Gagal menyimpan identitas: ${error.message}`, "error"); }
  }

  function navigate(page) {
    const titles = {dashboard:["OVERVIEW","Dashboard"], create:["TRANSAKSI BARU","Buat Nota"], identity:["PENGATURAN","Identitas Usaha"], history:["ARSIP TRANSAKSI","Riwayat"]};
    document.querySelectorAll(".page").forEach(el => el.classList.toggle("active", el.id === `page-${page}`));
    document.querySelectorAll(".nav-item").forEach(el => el.classList.toggle("active", el.dataset.page === page));
    $("pageEyebrow").textContent = titles[page][0]; $("pageTitle").textContent = titles[page][1];
    if (page === "create" && !state.reservation && !state.editingTx) newReservation();
    if (page === "identity") loadIdentityForm();
    if (page === "history") { renderHistory(); scheduleAutoSync(); }
    if (page === "dashboard") { renderDashboard(); scheduleAutoSync(); }
    window.scrollTo({top:0, behavior:"smooth"});
  }
  function bindEvents() {
    document.querySelectorAll("[data-page]").forEach(btn => btn.addEventListener("click", () => navigate(btn.dataset.page)));
    $("addItemBtn").addEventListener("click", () => addItem());
    $("resetFormBtn").addEventListener("click", resetForm);
    $("saveBtn").addEventListener("click", saveTransaction);
    $("paper").addEventListener("change", () => { $("customWrap").classList.toggle("hidden", $("paper").value !== "custom"); renderForm(); });
    ["customer","phone","address","cashier","discount","extra","tax","paid","paymentMethod","notes","customWidth"].forEach(id => $(id).addEventListener("input", renderForm));
    $("categorySelect").addEventListener("change", renderForm);
    $("printBtn").addEventListener("click", () => printData(state.savedTx || currentFormData()));
    $("pdfBtn").addEventListener("click", () => { const data = state.savedTx || currentFormData(); downloadPdf(data, data.nomor_nota); });
    $("jpgBtn").addEventListener("click", () => { const data = state.savedTx || currentFormData(); downloadJpg(data, data.nomor_nota); });
    $("saveIdentityBtn").addEventListener("click", saveIdentity);
    $("logoUpload").addEventListener("change", async event => { try { state.settings.logoData = await fileToCompressedData(event.target.files[0], 480, 480, .76); updateIdentityPreview(); } catch(e) { showMessage("identityMessage", e.message, "error"); } event.target.value=""; });
    $("removeLogoBtn").addEventListener("click", () => { state.settings.logoData=""; updateIdentityPreview(); });
    $("signatureUpload").addEventListener("change", async event => { try { state.settings.signatureData = await fileToCompressedData(event.target.files[0], 700, 220, .78); switchSignatureTab("upload"); updateIdentityPreview(); } catch(e) { showMessage("identityMessage", e.message, "error"); } event.target.value=""; });
    $("removeSignatureBtn").addEventListener("click", () => { state.settings.signatureData=""; state.signatureHasInk=false; updateIdentityPreview(); });
    document.querySelectorAll("[data-sign-tab]").forEach(btn => btn.addEventListener("click", () => switchSignatureTab(btn.dataset.signTab)));
    const syncNowBtn = $("syncNowBtn");
    if (syncNowBtn) syncNowBtn.addEventListener("click", async () => {
      if (state.mode !== "cloud" || !state.bridgeReady) {
        await attemptAutoReconnect();
        if (state.mode === "cloud" && state.bridgeReady) toast("Koneksi pulih dan riwayat berhasil disinkronkan.");
        else toast("Belum berhasil terhubung. Aplikasi akan mencoba lagi otomatis.");
        return;
      }
      refreshTransactions().then(() => toast("Riwayat berhasil disinkronkan.")).catch(error => toast(`Sinkronisasi gagal: ${error.message}`));
    });
    $("historySearch").addEventListener("input", renderHistory); $("historyCategory").addEventListener("change", renderHistory); $("historyStatus").addEventListener("change", renderHistory);
    document.body.addEventListener("click", event => {
      const edit = event.target.closest("[data-edit-tx]"); if (edit) { editTransaction(edit.dataset.editTx); return; }
      const view = event.target.closest("[data-view-tx]"); if (view) { openTransaction(view.dataset.viewTx); return; }
      const go = event.target.closest("[data-go]"); if (go) navigate(go.dataset.go);
      if (event.target.closest("[data-close-modal]")) closeModal();
    });
    $("modalEditBtn").addEventListener("click", () => { if (state.activeModalTx) editTransaction(state.activeModalTx.transaction_id); });
    $("modalPrintBtn").addEventListener("click", () => { if (state.activeModalTx) printData({...state.activeModalTx, settings:state.settings}); });
    $("modalPdfBtn").addEventListener("click", () => { if (state.activeModalTx) downloadPdf({...state.activeModalTx, settings:state.settings}, state.activeModalTx.nomor_nota); });
    $("modalJpgBtn").addEventListener("click", () => { if (state.activeModalTx) downloadJpg({...state.activeModalTx, settings:state.settings}, state.activeModalTx.nomor_nota); });
    document.addEventListener("keydown", event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==="k") { event.preventDefault(); navigate("history"); $("historySearch").focus(); } if (event.key==="Escape") closeModal(); });
  }
  function updateTodayLabel() {
    const d = dateParts(); $("todayLabel").textContent = `${d.day}, ${d.date}`;
  }

  document.addEventListener("DOMContentLoaded", async () => {
    bindEvents(); setupSignatureCanvas(); updateTodayLabel();
    await initStorage();
    loadIdentityForm();
    state.items = [{name:"",qty:1,price:0}]; rebuildItems();
    renderDashboard(); renderHistory(); renderForm();
    await newReservation();
    window.addEventListener("focus", scheduleAutoSync);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") scheduleAutoSync(); });
    setInterval(() => {
      updateTodayLabel();
      if (!state.savedTx) renderForm();
      scheduleAutoSync();
    }, 30000);
  });
})();
