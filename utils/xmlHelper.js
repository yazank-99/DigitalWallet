// ============================================
//  XML HELPER - lightweight, dependency-free helpers for the XML bridge
// ============================================

function escapeXml(value) {
  if (value === undefined || value === null) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function unescapeXml(value) {
  if (value === undefined || value === null) return value;
  return String(value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&"); // decode &amp; LAST
}

// Return the inner XML of <sectionName>...</sectionName>, or null.
function extractSection(xml, sectionName) {
  if (!xml) return null;
  const re = new RegExp(`<${sectionName}>([\\s\\S]*?)</${sectionName}>`, "i");
  const m = xml.match(re);
  return m ? m[1] : null;
}

// Return the inner text of <tagName>...</tagName> within the given string, or null.
// Callers pass a scoped section string so e.g. <auth><username> and
// <actor><username> never collide.
function extractTag(xml, tagName) {
  if (!xml) return null;
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "i");
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}

// Basic well-formedness: non-empty, has a matching root open/close in order, and
// rejects unescaped raw '&' / stray '<' inside text content.
function isWellFormedBasicXml(xml, rootTag) {
  if (!xml || typeof xml !== "string") return false;
  const t = xml.trim();
  if (!t) return false;
  const openIdx = t.indexOf(`<${rootTag}`);
  const closeIdx = t.indexOf(`</${rootTag}>`);
  if (openIdx === -1 || closeIdx === -1 || openIdx >= closeIdx) return false;
  // Reject a raw '&' that is not the start of a valid entity (so "A & B" fails
  // but "A &amp; B", "&lt;", "&#39;", "&#x27;" all pass).
  if (/&(?!(amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;))/.test(t)) return false;
  // Reject a stray '<' not starting a tag / prolog / comment (so "A < B" fails
  // but every real tag, "</tag>", "<?xml ...?>", "<!-- -->" pass).
  if (/<(?![a-zA-Z\/?!])/.test(t)) return false;
  return true;
}

// Build an <error> XML document. `details` (object) carries extra fields; it is
// also emitted as a JSON blob (<detailsJson>) so the JSON bridge can reconstruct
// the exact original error body losslessly.
function buildErrorXml({ code, message, details, dbConnectedBit, dbDisconnectedBit, scope }) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<error>\n';
  xml += `  <code>${escapeXml(code)}</code>\n`;
  xml += `  <message>${escapeXml(message)}</message>\n`;
  if (scope !== undefined) xml += `  <scope>${escapeXml(scope)}</scope>\n`;
  if (dbConnectedBit !== undefined) xml += `  <dbConnectedBit>${dbConnectedBit}</dbConnectedBit>\n`;
  if (dbDisconnectedBit !== undefined) xml += `  <dbDisconnectedBit>${dbDisconnectedBit}</dbDisconnectedBit>\n`;
  if (details && typeof details === "object" && Object.keys(details).length > 0) {
    xml += `  <detailsJson>${escapeXml(JSON.stringify(details))}</detailsJson>\n`;
  }
  xml += "</error>";
  return xml;
}

// Build a <sendMoneyResponse> XML document from a success body
// ({ success, message, idempotentReplay?, data }).
function buildSendMoneyResponseXml(resultBody) {
  const d = resultBody.data || {};
  const timestamp = d.timestamp ? new Date(d.timestamp).toISOString() : "";
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<sendMoneyResponse>\n';
  xml += `  <success>true</success>\n`;
  xml += `  <message>${escapeXml(resultBody.message)}</message>\n`;
  xml += `  <idempotentReplay>${resultBody.idempotentReplay === true}</idempotentReplay>\n`;
  xml += "  <data>\n";
  xml += `    <transactionId>${escapeXml(d.transactionId)}</transactionId>\n`;
  xml += `    <type>${escapeXml(d.type)}</type>\n`;
  xml += `    <from>${escapeXml(d.from)}</from>\n`;
  xml += `    <to>${escapeXml(d.to)}</to>\n`;
  xml += `    <amount>${d.amount}</amount>\n`;
  xml += `    <currency>${escapeXml(d.currency)}</currency>\n`;
  if (d.note !== null && d.note !== undefined) xml += `    <note>${escapeXml(d.note)}</note>\n`;
  if (d.reference !== null && d.reference !== undefined) xml += `    <reference>${escapeXml(d.reference)}</reference>\n`;
  xml += `    <senderNewBalance>${d.senderNewBalance}</senderNewBalance>\n`;
  xml += `    <timestamp>${escapeXml(timestamp)}</timestamp>\n`;
  xml += "  </data>\n";
  xml += "</sendMoneyResponse>";
  return xml;
}

// Optional tag: omit entirely when value is null/undefined.
function optTag(indent, name, value) {
  if (value === null || value === undefined) return "";
  return `${indent}<${name}>${escapeXml(value)}</${name}>\n`;
}

function buildUserLookupResponseXml(d) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<userLookupResponse>\n';
  xml += "  <success>true</success>\n  <data>\n";
  xml += `    <username>${escapeXml(d.username)}</username>\n`;
  xml += `    <phone>${escapeXml(d.phone)}</phone>\n`;
  xml += `    <name>${escapeXml(d.name)}</name>\n`;
  xml += `    <balance>${escapeXml(d.balance)}</balance>\n`;
  xml += `    <currency>${escapeXml(d.currency)}</currency>\n`;
  xml += `    <status>${escapeXml(d.status)}</status>\n`;
  xml += "  </data>\n</userLookupResponse>";
  return xml;
}

function buildCreateMoneyRequestResponseXml(d) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<createMoneyRequestResponse>\n';
  xml += "  <success>true</success>\n  <data>\n";
  xml += `    <requestId>${escapeXml(d.requestId)}</requestId>\n`;
  xml += `    <from>${escapeXml(d.from)}</from>\n`;
  xml += `    <to>${escapeXml(d.to)}</to>\n`;
  xml += `    <amount>${d.amount}</amount>\n`;
  xml += `    <currency>${escapeXml(d.currency)}</currency>\n`;
  xml += optTag("    ", "note", d.note);
  xml += optTag("    ", "reference", d.reference);
  xml += `    <status>${escapeXml(d.status)}</status>\n`;
  xml += `    <expiresAt>${escapeXml(new Date(d.expiresAt).toISOString())}</expiresAt>\n`;
  xml += `    <createdAt>${escapeXml(new Date(d.createdAt).toISOString())}</createdAt>\n`;
  xml += "  </data>\n</createMoneyRequestResponse>";
  return xml;
}

function buildRequestLookupResponseXml(d) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<requestLookupResponse>\n';
  xml += "  <success>true</success>\n  <data>\n";
  xml += `    <requestId>${escapeXml(d.requestId)}</requestId>\n`;
  xml += `    <requester>${escapeXml(d.requester)}</requester>\n`;
  xml += `    <payer>${escapeXml(d.payer)}</payer>\n`;
  xml += `    <amount>${d.amount}</amount>\n`;
  xml += `    <currency>${escapeXml(d.currency)}</currency>\n`;
  xml += optTag("    ", "note", d.note);
  xml += `    <status>${escapeXml(d.status)}</status>\n`;
  xml += `    <expiresAt>${escapeXml(new Date(d.expiresAt).toISOString())}</expiresAt>\n`;
  xml += "  </data>\n</requestLookupResponse>";
  return xml;
}

function buildRespondMoneyRequestResponseXml(d) {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<respondMoneyRequestResponse>\n';
  xml += "  <success>true</success>\n  <data>\n";
  xml += `    <requestId>${escapeXml(d.requestId)}</requestId>\n`;
  xml += `    <action>${escapeXml(d.action)}</action>\n`;
  xml += `    <status>${escapeXml(d.status)}</status>\n`;
  if (d.transactionId !== undefined) xml += `    <transactionId>${escapeXml(d.transactionId)}</transactionId>\n`;
  if (d.amount !== undefined) xml += `    <amount>${d.amount}</amount>\n`;
  if (d.payerBalanceAfter !== undefined) xml += `    <payerBalanceAfter>${d.payerBalanceAfter}</payerBalanceAfter>\n`;
  if (d.requesterBalanceAfter !== undefined) xml += `    <requesterBalanceAfter>${d.requesterBalanceAfter}</requesterBalanceAfter>\n`;
  if (d.updatedAt !== undefined) xml += `    <updatedAt>${escapeXml(new Date(d.updatedAt).toISOString())}</updatedAt>\n`;
  xml += "  </data>\n</respondMoneyRequestResponse>";
  return xml;
}

function buildHistoryResponseXml(d) {
  const p = d.pagination;
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<moneyHistoryResponse>\n';
  xml += "  <success>true</success>\n  <data>\n";
  xml += "    <pagination>\n";
  xml += `      <total>${p.total}</total>\n`;
  xml += `      <page>${p.page}</page>\n`;
  xml += `      <limit>${p.limit}</limit>\n`;
  xml += `      <totalPages>${p.totalPages}</totalPages>\n`;
  xml += "    </pagination>\n";
  xml += "    <transactions>\n";
  for (const t of d.transactions) {
    xml += "      <transaction>\n";
    xml += `        <transactionId>${escapeXml(t.transactionId)}</transactionId>\n`;
    xml += `        <type>${escapeXml(t.type)}</type>\n`;
    xml += `        <direction>${escapeXml(t.direction)}</direction>\n`;
    xml += `        <from>${escapeXml(t.from)}</from>\n`;
    xml += `        <to>${escapeXml(t.to)}</to>\n`;
    xml += `        <amount>${t.amount}</amount>\n`;
    xml += `        <currency>${escapeXml(t.currency)}</currency>\n`;
    xml += optTag("        ", "note", t.note);
    xml += optTag("        ", "reference", t.reference);
    xml += `        <balanceBefore>${t.balanceBefore}</balanceBefore>\n`;
    xml += `        <balanceAfter>${t.balanceAfter}</balanceAfter>\n`;
    xml += `        <createdAt>${escapeXml(new Date(t.createdAt).toISOString())}</createdAt>\n`;
    xml += "      </transaction>\n";
  }
  xml += "    </transactions>\n";
  xml += "  </data>\n</moneyHistoryResponse>";
  return xml;
}

// ---- E-Voucher builders ----
function voucherEl(indent, v) {
  let x = `${indent}<voucher>\n`;
  x += `${indent}  <voucherId>${escapeXml(v.voucherId)}</voucherId>\n`;
  x += `${indent}  <name>${escapeXml(v.name)}</name>\n`;
  x += `${indent}  <category>${escapeXml(v.category)}</category>\n`;
  x += `${indent}  <product>${escapeXml(v.product)}</product>\n`;
  x += `${indent}  <price>${v.price}</price>\n`;
  x += `${indent}  <currency>${escapeXml(v.currency)}</currency>\n`;
  x += `${indent}  <stock>${v.stock}</stock>\n`;
  x += `${indent}  <inStock>${v.inStock}</inStock>\n`;
  x += `${indent}  <status>${escapeXml(v.status)}</status>\n`;
  x += `${indent}  <imageUrl>${escapeXml(v.imageUrl || "")}</imageUrl>\n`;
  x += `${indent}</voucher>\n`;
  return x;
}

function purchaseEl(indent, p, opts) {
  opts = opts || {};
  let x = `${indent}<purchase>\n`;
  x += `${indent}  <purchaseId>${escapeXml(p.purchaseId)}</purchaseId>\n`;
  x += `${indent}  <voucherId>${escapeXml(p.voucherId)}</voucherId>\n`;
  x += `${indent}  <voucherName>${escapeXml(p.voucherName)}</voucherName>\n`;
  x += `${indent}  <category>${escapeXml(p.category)}</category>\n`;
  x += `${indent}  <product>${escapeXml(p.product)}</product>\n`;
  x += `${indent}  <originalPrice>${p.originalPrice}</originalPrice>\n`;
  x += optTag(indent + "  ", "promoCode", p.promoCode);
  x += `${indent}  <discountPercent>${p.discountPercent}</discountPercent>\n`;
  x += `${indent}  <discountAmount>${p.discountAmount}</discountAmount>\n`;
  x += `${indent}  <finalPrice>${p.finalPrice}</finalPrice>\n`;
  x += `${indent}  <currency>${escapeXml(p.currency)}</currency>\n`;
  x += `${indent}  <imageUrl>${escapeXml(p.imageUrl || "")}</imageUrl>\n`;
  x += `${indent}  <pinCode>${escapeXml(p.pinCode)}</pinCode>\n`;
  x += `${indent}  <serialNumber>${escapeXml(p.serialNumber)}</serialNumber>\n`;
  x += `${indent}  <expiresAt>${escapeXml(p.expiresAt ? new Date(p.expiresAt).toISOString() : "")}</expiresAt>\n`;
  x += `${indent}  <transactionId>${escapeXml(p.transactionId)}</transactionId>\n`;
  if (opts.withBalances) {
    if (p.balanceBefore !== null && p.balanceBefore !== undefined) x += `${indent}  <balanceBefore>${p.balanceBefore}</balanceBefore>\n`;
    if (p.balanceAfter !== null && p.balanceAfter !== undefined) x += `${indent}  <balanceAfter>${p.balanceAfter}</balanceAfter>\n`;
  }
  x += `${indent}  <createdAt>${escapeXml(p.createdAt ? new Date(p.createdAt).toISOString() : "")}</createdAt>\n`;
  x += `${indent}</purchase>\n`;
  return x;
}

function buildListEVouchersResponseXml(vouchers) {
  let x = '<?xml version="1.0" encoding="UTF-8"?>\n<listEVouchersResponse>\n  <success>true</success>\n  <data>\n    <vouchers>\n';
  for (const v of vouchers) x += voucherEl("      ", v);
  x += "    </vouchers>\n  </data>\n</listEVouchersResponse>";
  return x;
}

function buildGetEVoucherResponseXml(v) {
  let x = '<?xml version="1.0" encoding="UTF-8"?>\n<getEVoucherResponse>\n  <success>true</success>\n  <data>\n';
  x += voucherEl("    ", v);
  x += "  </data>\n</getEVoucherResponse>";
  return x;
}

function buildPurchaseEVoucherResponseXml(data, idempotentReplay) {
  let x = '<?xml version="1.0" encoding="UTF-8"?>\n<purchaseEVoucherResponse>\n  <success>true</success>\n';
  x += `  <idempotentReplay>${idempotentReplay === true}</idempotentReplay>\n  <data>\n`;
  x += purchaseEl("    ", data, { withBalances: true });
  x += "  </data>\n</purchaseEVoucherResponse>";
  return x;
}

function buildMyEVouchersResponseXml(purchases) {
  let x = '<?xml version="1.0" encoding="UTF-8"?>\n<myEVouchersResponse>\n  <success>true</success>\n  <data>\n    <purchases>\n';
  for (const p of purchases) x += purchaseEl("      ", p);
  x += "    </purchases>\n  </data>\n</myEVouchersResponse>";
  return x;
}

function buildMyEVoucherDetailResponseXml(p) {
  let x = '<?xml version="1.0" encoding="UTF-8"?>\n<myEVoucherDetailResponse>\n  <success>true</success>\n  <data>\n';
  x += purchaseEl("    ", p, { withBalances: true });
  x += "  </data>\n</myEVoucherDetailResponse>";
  return x;
}

module.exports = {
  escapeXml,
  unescapeXml,
  extractSection,
  extractTag,
  isWellFormedBasicXml,
  buildErrorXml,
  buildSendMoneyResponseXml,
  buildUserLookupResponseXml,
  buildCreateMoneyRequestResponseXml,
  buildRequestLookupResponseXml,
  buildRespondMoneyRequestResponseXml,
  buildHistoryResponseXml,
  buildListEVouchersResponseXml,
  buildGetEVoucherResponseXml,
  buildPurchaseEVoucherResponseXml,
  buildMyEVouchersResponseXml,
  buildMyEVoucherDetailResponseXml,
};
