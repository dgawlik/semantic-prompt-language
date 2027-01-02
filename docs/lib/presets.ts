export interface PlaygroundPreset {
  id: string;
  title: string;
  badge: string;
  source: string;
}

export const PLAYGROUND_PRESETS: PlaygroundPreset[] = [
  {
    id: "order-pipeline",
    title: "Order Pipeline (ADTs + Traits + Effects)",
    badge: "Full Stack",
    source: `module order_pipeline;

pub struct LineItem {
  sku: string,
  qty: number,
  unit_price: number,
}

pub enum Discount {
  None,
  Percent(number),
  Flat { amount: number },
}

pub async effect OrderRepo {
  fn save(id: string, payload_json: string) -> Result[Null, Error];
}

trait Priced {
  fn line_total(self) -> number;
}

impl Priced for LineItem {
  fn line_total(self) -> number {
    self.qty * self.unit_price
  }
}

fn subtotal(items: Array[LineItem]) -> number {
  let sum = 0;
  for item in items {
    sum = sum + item.line_total();
  }
  sum
}

fn apply_discount(amount: number, d: Discount) -> number {
  let after = match d {
    Discount::None => amount,
    Discount::Percent(pct) => amount - ((amount * pct) / 100),
    Discount::Flat { amount: flat } => amount - flat,
  };
  if after < 0 { 0 } else { after }
}

pub fn save_total(id: string, total: number) -[OrderRepo]-> Result[string, Error] {
  let encoded = json_stringify({ id: id, total: total })?;
  OrderRepo.save(id, encoded)?;
  Ok(\`Saved #\${id}: $\${total.to[string]()}\`)
}

pub fn main() -> number {
  let items = [
    LineItem { sku: "BOOK", qty: 2, unit_price: 25 },
    LineItem { sku: "PEN", qty: 5, unit_price: 2 },
  ];
  items |> subtotal() |> apply_discount(Discount::Percent(10))
}

test "calculates discounted subtotal and mocks async OrderRepo" {
  assert_eq(main(), 54);
  with_effects {
    OrderRepo: { save: (_id: string, _p: string) => Ok(null) },
  } {
    assert_eq(save_total("ORD-1", 54), Ok("Saved #ORD-1: $54"));
  }
}`,
  },
  {
    id: "subtyping-rows",
    title: "Algebraic Subtyping & Row Polymorphism",
    badge: "Type System",
    source: `module subtyping_rows;

pub struct User { name: string, score: number }
pub struct Bot { name: string, score: number, model: string }

// Read-only row polymorphism: covariant in \`name\`
pub fn read_label(entity: { readonly name: Object, .. }) -> string {
  entity.name.to_string()
}

// Mutable row polymorphism: invariant in \`score\`
pub fn add_bonus(entity: { mut score: number, .. }, delta: number) -> number {
  entity.score = entity.score + delta;
  entity.score
}

pub fn main() -> string {
  let u = User { name: "Ada", score: 10 };
  let b = Bot { name: "Luna", score: 20, model: "v6" };
  let _u = add_bonus(u, 5);
  let _b = add_bonus(b, 7);
  \`\${read_label(u)}=\${u.score.to[string]()}, \${read_label(b)}=\${b.score.to[string]()}\`
}

test "row polymorphism works across distinct nominal structs" {
  assert_eq(main(), "Ada=15, Luna=27");
}`,
  },
  {
    id: "reflection-ffi",
    title: "Zero-Wrapper Reflection & Checked Math",
    badge: "Runtime",
    source: `module reflection_and_safety;

pub struct Profile {
  username: string,
  level: number,
}

pub fn main() -> { array_meta: string, ok_ctor: boolean, bad_ctor: boolean, safe_div: number } {
  let empty: Array[Profile] = [];
  let info = meta[Profile]();
  {
    array_meta: empty.meta().name,
    ok_ctor: info.construct(["ada", 99]).is_ok(),
    bad_ctor: info.construct(["ada", "not-a-number"]).is_err(),
    safe_div: 10.checked_div(0).unwrap_or(-1),
  }
}

test "runtime metadata and checked arithmetic stay 100% sound" {
  let res = main();
  assert_eq(res.array_meta, "Array[Profile]");
  assert_eq(res.ok_ctor, true);
  assert_eq(res.bad_ctor, true);
  assert_eq(res.safe_div, -1);
}`,
  },
  {
    id: "verified-ledger",
    title: "Formally Verified Ledger (Contracts + readonly struct)",
    badge: "Verified",
    source: `module verified_ledger;

pub readonly struct Receipt {
  amount: bigint,
  fee: bigint,
  invariant (self.amount > 0n) and (self.fee >= 0n),
}

pub struct Account {
  id: string,
  balance: bigint,
  invariant self.balance >= 0n,
}

impl Account {
  pub fn debit(self, amt: bigint) -> Null
    requires (amt > 0n) and (self.balance >= amt)
    modifies self
    ensures self.balance == (old(self.balance) - amt)
  {
    self.balance = self.balance - amt;
    null
  }

  pub fn credit(self, amt: bigint) -> Null
    requires amt > 0n
    modifies self
    ensures self.balance == (old(self.balance) + amt)
  {
    self.balance = self.balance + amt;
    null
  }
}

pub fn transfer(from: Account, to: Account, amt: bigint) -> Receipt
  requires (amt > 0n) and (from.balance >= amt) and (!ref_eq(from, to))
  modifies from, to
  ensures (from.balance + to.balance) == (old(from.balance) + old(to.balance))
{
  from.debit(amt);
  to.credit(amt);
  let r = Receipt { amount: amt, fee: 0n };
  Receipt { ..r, fee: 2n }
}

pub fn main() -> string {
  let alice = Account { id: "alice", balance: 100n };
  let bob = Account { id: "bob", balance: 40n };
  let r = transfer(alice, bob, 30n);
  let batch = [10n, 20n, 30n].freeze();
  let ok = forall x in batch => x > 0n;
  \`alice=\${alice.balance}, bob=\${bob.balance}, fee=\${r.fee}, all_pos=\${ok}\`
}

test "verified transfer preserves balances and enforces invariants" {
  let a = Account { id: "a", balance: 50n };
  let b = Account { id: "b", balance: 10n };
  let r = transfer(a, b, 20n);
  assert_eq(a.balance, 30n);
  assert_eq(b.balance, 30n);
  assert_eq(r.fee, 2n);
}`,
  },
  {
    id: "wasm-kernel",
    title: "WASM Arcade Physics Kernel",
    badge: "WASM",
    source: `module kernel;

pub fn clamp_paddle(x: number, max_x: number) -> number {
  if x < 0 {
    0
  } else if x > max_x {
    max_x
  } else {
    x
  }
}

pub fn move_paddle_x(paddle_x: number, dir_code: number, speed: number, max_x: number) -> number {
  let delta = dir_code * speed;
  let candidate = paddle_x + delta;
  clamp_paddle(candidate, max_x)
}

pub fn paddle_hit(ball_x: number, ball_y: number, paddle_x: number, paddle_w: number, paddle_y: number) -> number {
  let paddle_right = paddle_x + paddle_w;
  let at_row = ball_y >= paddle_y;
  let in_span = (ball_x >= paddle_x) and (ball_x <= paddle_right);
  if at_row and in_span { 1 } else { 0 }
}

pub fn main() -> number {
  let px = move_paddle_x(8, 1, 2, 15);
  paddle_hit(11, 11, px, 5, 11)
}

test "pure kernel physics compiles cleanly to JS and WebAssembly" {
  assert_eq(clamp_paddle(-3, 20), 0);
  assert_eq(clamp_paddle(25, 20), 20);
  assert_eq(main(), 1);
}`,
  },
];
