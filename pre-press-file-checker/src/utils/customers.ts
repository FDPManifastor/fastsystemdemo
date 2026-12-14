/**
 * Klanten afleiden uit de opdrachten. Er is geen aparte klantentabel: opdrachten met hetzelfde
 * e-mailadres of telefoonnummer horen bij dezelfde klant (ook als de naam iets anders is gespeld).
 * Zonder e-mail en telefoon telt de naam.
 */

type AnyOrder = Record<string, any>;

export interface Customer {
  /** Vaste sleutel voor notities: e-mail, anders telefoon, anders naam (met voorvoegsel). */
  key: string;
  /** Alle sleutels van deze klant (e:…, p:…, n:…), om notities terug te vinden. */
  keys: string[];
  name: string;
  contactPerson: string;
  email: string;
  phone: string;
  address: string;
  orders: AnyOrder[];
  firstOrderAt: string;
  lastOrderAt: string;
  /** Som van de orderbedragen (incl. btw) van opdrachtbonnen, zonder geannuleerde. */
  total: number;
  /** Nog te betalen volgens de bon. */
  owed: number;
  branches: string[];
}

export const normalizeEmail = (value: unknown) => {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
};

/** Alleen cijfers; 06… en +316… / 00316… worden hetzelfde nummer. */
export const normalizePhone = (value: unknown) => {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('0031')) digits = `0${digits.slice(4)}`;
  else if (digits.startsWith('31') && digits.length === 11) digits = `0${digits.slice(2)}`;
  return digits.length >= 8 ? digits : '';
};

export const normalizeName = (value: unknown) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

export const isCancelled = (order: AnyOrder) => order.order_status === 'Geannuleerd';

export const orderAmount = (order: AnyOrder) => (isCancelled(order) ? 0 : Math.max(0, Number(order.grand_total) || 0));

export const orderOwed = (order: AnyOrder) =>
  !isCancelled(order) && order.payment_status && order.payment_status !== 'Volledig betaald'
    ? Math.max(0, Number(order.remaining ?? order.grand_total ?? 0))
    : 0;

function keysOf(order: AnyOrder) {
  const keys: string[] = [];
  const email = normalizeEmail(order.clientEmail);
  const phone = normalizePhone(order.clientPhone);
  if (email) keys.push(`e:${email}`);
  if (phone) keys.push(`p:${phone}`);
  if (!keys.length) {
    const name = normalizeName(order.clientName || order.contact_person);
    keys.push(name ? `n:${name}` : `o:${order.id}`);
  }
  return keys;
}

export function groupCustomers(orders: AnyOrder[]): Customer[] {
  // Union-find over de sleutels: opdrachten die een e-mail of telefoon delen komen samen.
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let node = key;
    while (parent.get(node) !== root) {
      const next = parent.get(node)!;
      parent.set(node, root);
      node = next;
    }
    return root;
  };
  const orderKeys = orders.map((order) => {
    const keys = keysOf(order);
    keys.forEach((key) => { if (!parent.has(key)) parent.set(key, key); });
    for (let i = 1; i < keys.length; i += 1) {
      const a = find(keys[0]);
      const b = find(keys[i]);
      if (a !== b) parent.set(b, a);
    }
    return keys;
  });

  const groups = new Map<string, { orders: AnyOrder[]; keys: Set<string> }>();
  orders.forEach((order, index) => {
    const root = find(orderKeys[index][0]);
    const group = groups.get(root) || { orders: [], keys: new Set<string>() };
    group.orders.push(order);
    orderKeys[index].forEach((key) => group.keys.add(key));
    groups.set(root, group);
  });

  return [...groups.values()].map(({ orders: list, keys }) => {
    const sorted = [...list].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const latest = sorted[0];
    const pick = (field: string) => String(sorted.find((order) => String(order[field] || '').trim() && order[field] !== '-')?.[field] || '');
    const keyList = [...keys].sort();
    const primary = keyList.find((key) => key.startsWith('e:')) || keyList.find((key) => key.startsWith('p:')) || keyList[0];
    return {
      key: primary,
      keys: keyList,
      // Nieuwste naam, maar liefst een netjes geschreven variant (niet alles in kleine letters).
      name: String(
        sorted.map((order) => String(order.clientName || order.contact_person || '').trim()).find((name) => /[A-Z]/.test(name))
        || latest.clientName || latest.contact_person || 'Onbekende klant',
      ),
      contactPerson: pick('contact_person'),
      email: pick('clientEmail'),
      phone: pick('clientPhone'),
      address: [pick('client_address'), pick('client_postcode_city')].filter(Boolean).join(', '),
      orders: sorted,
      firstOrderAt: String(sorted[sorted.length - 1].createdAt || ''),
      lastOrderAt: String(latest.createdAt || ''),
      total: Math.round(sorted.reduce((sum, order) => sum + orderAmount(order), 0) * 100) / 100,
      owed: Math.round(sorted.reduce((sum, order) => sum + orderOwed(order), 0) * 100) / 100,
      branches: [...new Set(sorted.map((order) => String(order.branch || '')).filter(Boolean))],
    };
  });
}
