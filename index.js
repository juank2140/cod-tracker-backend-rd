require('dotenv').config();
const express = require('express');
const crypto  = require('crypto');
const axios   = require('axios');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── HELPERS ───────────────────────────────────────────────
const genId  = () => 'P' + Date.now().toString(36).toUpperCase().slice(-5);
const fmtDOP = (n) => 'RD$' + Number(n || 0).toLocaleString('es-DO');

// ── FIREBASE REST (sin service account, reglas públicas) ──
const FB = process.env.FIREBASE_DATABASE_URL;
async function fbWrite(path, data) {
  const r = await axios.post(`${FB}/${path}.json`, data);
  return r.data;
}
async function fbUpdate(path, data) {
  const r = await axios.patch(`${FB}/${path}.json`, data);
  return r.data;
}
async function fbGet(path) {
  const r = await axios.get(`${FB}/${path}.json`);
  return r.data;
}

// ── MAPEAR PRODUCTO SHOPIFY → NOMBRE LEGIBLE ──────────────
function mapearProducto(lineItems) {
  if (!lineItems?.length) return 'Producto';
  const item = lineItems[0];
  const nombre   = item.title || item.name || 'Producto';
  const variante = item.variant_title && item.variant_title !== 'null' ? item.variant_title : '';
  const qty      = item.quantity || 1;
  if (variante && variante.toLowerCase() !== 'default title') {
    const m = variante.match(/x?\s*(\d+)/i);
    return m ? `${nombre} x${m[1]}` : `${nombre} · ${variante}`;
  }
  return qty > 1 ? `${nombre} x${qty}` : `${nombre} x1`;
}

// ── MAPEAR ESTADO SHOPIFY → ESTADO COD ───────────────────
function mapearEstado(order) {
  if (order.fulfillment_status === 'fulfilled' || order.fulfillment_status === 'partial') return 'enviado';
  if (order.financial_status === 'paid') return 'confirmado';
  return 'pendiente';
}

// ── ENVIAR WHATSAPP (WasenderAPI) ─────────────────────────
// Número RD: +1 (809/829/849) XXXXXXX
async function enviarWhatsApp(telefono, mensaje) {
  if (!process.env.WASENDER_API_KEY) {
    console.log('⚠️  WhatsApp no configurado');
    return null;
  }
  let tel = telefono.replace(/\D/g, '');
  // Formato E.164 para RD: +18091234567
  if (tel.length === 10 && (tel.startsWith('809') || tel.startsWith('829') || tel.startsWith('849'))) {
    tel = '1' + tel;
  }
  if (!tel.startsWith('+')) tel = '+' + tel;

  try {
    const res = await axios.post(
      'https://www.wasenderapi.com/api/send-message',
      { to: tel, text: mensaje },
      { headers: { Authorization: `Bearer ${process.env.WASENDER_API_KEY}`, 'Content-Type': 'application/json' } }
    );
    console.log(`✅ WhatsApp enviado a ${tel}`);
    return res.data;
  } catch (e) {
    console.error('❌ Error WhatsApp:', e.response?.data || e.message);
    return null;
  }
}

// ── CONSULTAR DROPI ───────────────────────────────────────
// Verifica si Dropi opera en RD antes de usar esto.
// Si no opera, esta función retornará null y el sistema
// continuará sin análisis de riesgo.
async function consultarDropi(telefono) {
  try {
    const config = await fbGet('config');
    const token  = config?.dropiToken;
    if (!token) return null;
    const tel = telefono.replace(/\D/g, '').slice(-10);
    const url = `https://api-v2.dropi.co/bff/customers/fingerprint/v2?country_code=DO&user_id=${process.env.DROPI_USER_ID || ''}&phone=${tel}&months=0`;
    const res = await axios.get(url, {
      headers: { 'X-Authorization': `Bearer ${token}`, 'X-Host': 'do', Accept: 'application/json' },
      timeout: 8000,
    });
    const data = res.data?.data;
    if (!data?.found) return { found: false, riesgo: 'Sin historial', color: 'gray', tipo: 'Nuevo' };
    const gp = data.global_profile;
    return {
      found: true,
      riesgo: gp.risk_label || 'Sin historial',
      color:  gp.risk_color || 'gray',
      tipo:   gp.buyer_type || 'Nuevo',
      totalPedidos: gp.lifetime_totals?.orders    || 0,
      entregados:   gp.lifetime_totals?.delivered || 0,
      devueltos:    gp.lifetime_totals?.returned  || 0,
    };
  } catch (e) {
    console.error('❌ Error Dropi:', e.response?.data || e.message);
    return null;
  }
}

// ── MIDDLEWARE ────────────────────────────────────────────
app.use((req, res, next) => {
  let data = '';
  req.on('data', chunk => { data += chunk; });
  req.on('end', () => {
    req.rawBody = data;
    try { req.body = JSON.parse(data); } catch { req.body = {}; }
    next();
  });
});
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  next();
});

// ── VERIFICAR HMAC SHOPIFY ────────────────────────────────
function verificarWebhook(rawBody, hmacHeader) {
  if (!process.env.SHOPIFY_WEBHOOK_SECRET) return true;
  const hash = crypto.createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET)
    .update(rawBody, 'utf8').digest('base64');
  return hash === hmacHeader;
}

// ── HEALTH CHECK ──────────────────────────────────────────
app.get('/', (req, res) => res.json({
  status: 'online',
  service: 'COD Tracker Backend — República Dominicana',
  version: '1.0.0',
  timestamp: new Date().toISOString(),
}));

// ── WEBHOOK: NUEVO PEDIDO ─────────────────────────────────
app.post('/webhook/orders/create', async (req, res) => {
  if (!verificarWebhook(req.rawBody, req.headers['x-shopify-hmac-sha256'])) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  res.status(200).json({ received: true });

  const order = req.body;
  console.log(`\n📦 Nuevo pedido Shopify RD: #${order.order_number}`);

  try {
    const telefono = order.shipping_address?.phone || order.billing_address?.phone || order.phone || order.customer?.phone || '';
    const nombre   = order.shipping_address?.name || `${order.customer?.first_name || ''} ${order.customer?.last_name || ''}`.trim() || 'Cliente';
    const ciudad   = order.shipping_address?.city || '';
    const direccion = order.shipping_address ? `${order.shipping_address.address1 || ''} ${order.shipping_address.address2 || ''}`.trim() : '';
    const producto = mapearProducto(order.line_items);
    const valor    = Math.round(parseFloat(order.total_price || 0));
    const estado   = mapearEstado(order);
    const id       = genId();

    // Análisis Dropi (si está disponible en RD)
    let dropiData = null;
    if (telefono && process.env.DROPI_USER_ID) {
      dropiData = await consultarDropi(telefono);
      if (dropiData) console.log(`🔍 Dropi: ${dropiData.riesgo}`);
    }

    const pedido = {
      id,
      shopifyOrderId:     String(order.id),
      shopifyOrderNumber: String(order.order_number),
      nombre,
      telefono: telefono.replace(/\D/g, '').slice(-10),
      ciudad,
      direccion,
      producto,
      valor,
      transportadora: '',
      guia:    '',
      estado,
      intentos: '0',
      novedad:  '',
      notas:    `Shopify #${order.order_number}`,
      creadoEn:     Date.now(),
      actualizadoEn: Date.now(),
      historial: [{ estado, fecha: Date.now(), nota: 'Pedido creado desde Shopify RD' }],
      fuente: 'shopify',
      dropi:  dropiData || null,
    };

    await fbWrite('pedidos', pedido);
    console.log(`✅ Pedido ${id} guardado`);

    // WhatsApp de confirmación
    if (telefono) {
      await enviarWhatsApp(telefono,
        `¡Hola ${nombre.split(' ')[0]}! 😊\n\n` +
        `Tu pedido de *${producto}* está listo para ser procesado por *${fmtDOP(valor)}*.\n\n` +
        `Solo responde *SÍ* para confirmar y lo enviamos enseguida 🚀\n\n` +
        `_${process.env.TIENDA_NOMBRE || 'Tu Tienda RD'}_`
      );
    }
  } catch (err) {
    console.error('❌ Error procesando pedido:', err.message);
  }
});

// ── WEBHOOK: PEDIDO ACTUALIZADO (guía de Shopify) ─────────
app.post('/webhook/orders/updated', async (req, res) => {
  if (!verificarWebhook(req.rawBody, req.headers['x-shopify-hmac-sha256'])) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  res.status(200).json({ received: true });

  const order = req.body;
  console.log(`\n🔄 Pedido actualizado: #${order.order_number}`);

  try {
    const pedidos = await fbGet('pedidos');
    if (!pedidos) return;

    const entry = Object.entries(pedidos).find(([, p]) => p.shopifyOrderId === String(order.id));
    if (!entry) return;

    const [firebaseKey, pedido] = entry;
    const nuevoEstado = mapearEstado(order);
    const cambios = { actualizadoEn: Date.now() };
    const historial = pedido.historial || [];

    if (pedido.estado !== nuevoEstado) {
      cambios.estado = nuevoEstado;
      historial.push({ estado: nuevoEstado, fecha: Date.now(), nota: 'Actualizado desde Shopify' });
      cambios.historial = historial;
    }

    // Extraer guía del fulfillment
    const fulfillments = order.fulfillments || [];
    if (fulfillments.length) {
      const last = fulfillments[fulfillments.length - 1];
      if (last.tracking_number && last.tracking_number !== pedido.guia) {
        cambios.guia           = last.tracking_number;
        cambios.transportadora = last.tracking_company || pedido.transportadora || '';
        if (!cambios.historial) cambios.historial = historial;
        historial.push({ estado: nuevoEstado, fecha: Date.now(), nota: `Guía ${last.tracking_number}` });
        cambios.historial = historial;

        // WhatsApp con guía
        if (pedido.telefono) {
          await enviarWhatsApp(pedido.telefono,
            `🚚 *¡Tu pedido va en camino!*\n\n` +
            `Hola ${(pedido.nombre || '').split(' ')[0]}, tu *${pedido.producto}* fue despachado.\n\n` +
            `📦 *Guía:* ${last.tracking_number}\n` +
            `🏢 *Transportadora:* ${cambios.transportadora}\n\n` +
            `_${process.env.TIENDA_NOMBRE || 'Tu Tienda RD'}_`
          );
        }
      }
    }

    await fbUpdate(`pedidos/${firebaseKey}`, cambios);
  } catch (err) {
    console.error('❌ Error actualizando pedido:', err.message);
  }
});

// ── WEBHOOK: CONFIRMACIÓN POR WHATSAPP ────────────────────
app.post('/whatsapp/incoming', async (req, res) => {
  res.status(200).json({ ok: true });

  const messages  = req.body?.data?.messages;
  const texto     = messages?.messageBody || '';
  const remoteJid = messages?.key?.cleanedRemoteJid || messages?.key?.remoteJid || '';
  if (!texto || !remoteJid) return;

  const respuesta = texto.trim().toLowerCase();
  const tel       = remoteJid.replace(/\D/g, '').slice(-10);
  console.log(`\n📱 WhatsApp RD de ${tel}: "${respuesta}"`);

  const esConfirmacion = ['si','sí','yes','ok','dale','confirmo','1','claro','sipo','afirmativo'].includes(respuesta);
  if (!esConfirmacion) return;

  try {
    const pedidos = await fbGet('pedidos');
    if (!pedidos) return;

    const entry = Object.entries(pedidos).find(([, p]) => p.telefono === tel && p.estado === 'pendiente');
    if (!entry) return;

    const [firebaseKey, pedido] = entry;
    const historial = pedido.historial || [];
    historial.push({ estado: 'confirmado', fecha: Date.now(), nota: 'Confirmado por WhatsApp' });

    await fbUpdate(`pedidos/${firebaseKey}`, { estado: 'confirmado', actualizadoEn: Date.now(), historial });
    console.log(`✅ Pedido ${pedido.id} confirmado`);

    await enviarWhatsApp(tel,
      `✅ *¡Perfecto ${pedido.nombre.split(' ')[0]}!*\n\n` +
      `Tu pedido está confirmado. Pronto te enviamos el número de guía.\n\n` +
      `_${process.env.TIENDA_NOMBRE || 'Tu Tienda RD'}_`
    );
  } catch (err) {
    console.error('❌ Error confirmación WhatsApp:', err.message);
  }
});

// ── ENDPOINT: NOTIFICAR GUÍA (desde COD Tracker) ──────────
app.post('/api/notify-guide', async (req, res) => {
  const { firebaseKey, guia, transportadora, telefono, nombre, producto } = req.body || {};
  if (!firebaseKey || !guia || !telefono) {
    return res.status(400).json({ error: 'Faltan: firebaseKey, guia, telefono' });
  }
  try {
    const pedidos = await fbGet('pedidos');
    const pedido  = pedidos?.[firebaseKey];
    if (!pedido) return res.status(404).json({ error: 'Pedido no encontrado' });

    const historial = pedido.historial || [];
    historial.push({ estado: 'enviado', fecha: Date.now(), nota: `Guía ${guia} — ${transportadora}` });
    await fbUpdate(`pedidos/${firebaseKey}`, { estado: 'enviado', guia, transportadora, actualizadoEn: Date.now(), historial });

    await enviarWhatsApp(telefono || pedido.telefono,
      `🚚 *¡Tu pedido va en camino!*\n\n` +
      `Hola ${(nombre || pedido.nombre || '').split(' ')[0]}, tu *${producto || pedido.producto}* fue despachado.\n\n` +
      `📦 *Guía:* ${guia}\n🏢 *Transportadora:* ${transportadora}\n\n` +
      `_${process.env.TIENDA_NOMBRE || 'Tu Tienda RD'}_`
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── ENDPOINT: REINTENTOS DE CONFIRMACIÓN ─────────────────
app.post('/api/retry-confirmation', async (req, res) => {
  try {
    const pedidos = await fbGet('pedidos');
    if (!pedidos) return res.json({ retried: 0 });
    const ahora = Date.now(), DOS_HORAS = 2 * 60 * 60 * 1000;
    let retried = 0;
    for (const [key, pedido] of Object.entries(pedidos)) {
      if (pedido.estado !== 'pendiente' || !pedido.telefono) continue;
      if (ahora - (pedido.actualizadoEn || pedido.creadoEn) < DOS_HORAS) continue;
      if (parseInt(pedido.intentos || 0) >= 3) continue;
      await enviarWhatsApp(pedido.telefono,
        `Hola ${pedido.nombre.split(' ')[0]} 👋\n\n` +
        `Te escribimos de nuevo sobre tu pedido de *${pedido.producto}*.\n\n` +
        `¿Confirmas tu entrega? Responde *SÍ* ✅\n\n` +
        `_${process.env.TIENDA_NOMBRE || 'Tu Tienda RD'}_`
      );
      await fbUpdate(`pedidos/${key}`, { intentos: String(parseInt(pedido.intentos || 0) + 1), actualizadoEn: Date.now() });
      retried++;
    }
    res.json({ ok: true, retried });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── ENDPOINT: TOKEN DROPI (si aplica en RD) ───────────────
app.post('/api/dropi-token', async (req, res) => {
  const { token } = req.body || {};
  if (!token?.startsWith('eyJ')) return res.status(400).json({ error: 'Token inválido' });
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
    const expDate = new Date(payload.exp * 1000);
    if (expDate < new Date()) return res.status(400).json({ error: 'Token expirado' });
    await fbUpdate('config', { dropiToken: token, dropiTokenExp: payload.exp, dropiTokenUpdated: Date.now() });
    const horas = Math.round((payload.exp - Date.now() / 1000) / 3600);
    res.json({ ok: true, expira: expDate.toLocaleString('es-DO', { timeZone: 'America/Santo_Domingo' }), horasRestantes: horas });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── ENDPOINT: ESTADÍSTICAS ────────────────────────────────
app.get('/api/stats', async (req, res) => {
  try {
    const pedidos = await fbGet('pedidos');
    if (!pedidos) return res.json({ total: 0 });
    const arr = Object.values(pedidos);
    const stats = {
      total:        arr.length,
      pendiente:    arr.filter(p => p.estado === 'pendiente').length,
      confirmado:   arr.filter(p => p.estado === 'confirmado').length,
      enviado:      arr.filter(p => p.estado === 'enviado').length,
      entregado:    arr.filter(p => p.estado === 'entregado').length,
      devuelto:     arr.filter(p => p.estado === 'devuelto').length,
      novedad:      arr.filter(p => p.estado === 'novedad').length,
      noConfirmado: arr.filter(p => p.estado === 'no-confirmado').length,
      recaudado:    arr.filter(p => p.estado === 'entregado').reduce((a, b) => a + Number(b.valor || 0), 0),
    };
    const conf = stats.confirmado + stats.enviado + stats.entregado + stats.devuelto + stats.novedad;
    const base = conf + stats.pendiente + stats.noConfirmado;
    stats.tasaConfirmacion = base ? Math.round(conf / base * 100) : 0;
    stats.tasaEntrega = (stats.entregado + stats.devuelto) ? Math.round(stats.entregado / (stats.entregado + stats.devuelto) * 100) : 0;
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── ENDPOINT: PEDIR DIRECCIÓN MEJORADA ───────────────────
app.post('/api/pedir-direccion', async (req, res) => {
  const { firebaseKey, telefono, nombre, direccionActual } = req.body || {};
  if (!telefono || !nombre) return res.status(400).json({ error: 'Faltan datos' });

  try {
    const nombreCorto = (nombre || '').split(' ')[0];
    const msg = direccionActual
      ? `Hola ${nombreCorto} 📍\n\nTenemos un problema con tu dirección de entrega:\n\n_"${direccionActual}"_\n\nNecesitamos una dirección más completa para asegurarnos de entregarte tu *LiberaT x4* sin inconvenientes.\n\nPor favor envíanos tu dirección con:\n✅ Calle y número\n✅ Sector o barrio\n✅ Ciudad\n✅ Referencia si aplica\n\n¡Gracias! 🙏\n\n_${process.env.TIENDA_NOMBRE || 'Liberat RD'}_`
      : `Hola ${nombreCorto} 📍\n\nAún no tenemos tu dirección de entrega para tu pedido de *LiberaT x4*.\n\nPor favor envíanos:\n✅ Calle y número\n✅ Sector o barrio\n✅ Ciudad\n✅ Referencia si aplica\n\n¡Gracias! 🙏\n\n_${process.env.TIENDA_NOMBRE || 'Liberat RD'}_`;

    await enviarWhatsApp(telefono, msg);

    // Registrar en historial del pedido
    if (firebaseKey) {
      const pedido = await fbGet(`pedidos/${firebaseKey}`);
      if (pedido) {
        const historial = pedido.historial || [];
        historial.push({ estado: pedido.estado, fecha: Date.now(), nota: '📍 Se solicitó dirección mejorada por WhatsApp' });
        await fbUpdate(`pedidos/${firebaseKey}`, { historial, actualizadoEn: Date.now() });
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── ARRANCAR ──────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀 COD Tracker Backend — República Dominicana`);
  console.log(`   Puerto:     ${PORT}`);
  console.log(`   Tienda:     ${process.env.SHOPIFY_STORE}`);
  console.log(`   Firebase:   ${process.env.FIREBASE_DATABASE_URL}`);
  console.log(`   WhatsApp:   ${process.env.WASENDER_API_KEY ? '✅ configurado' : '❌ no configurado'}`);
  console.log(`   Dropi:      ${process.env.DROPI_USER_ID ? '✅ user_id=' + process.env.DROPI_USER_ID : '— no configurado'}\n`);
});

module.exports = app;
