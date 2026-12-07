// An estimate or invoice as a PDF, laid out by Typst (render.ts). Every word, date, amount and
// picture comes worked out from document.ts as JSON (sys.inputs.data), read as data and shown as
// words: nothing in it is ever run as Typst.
//
// Sizes are in the CSS px of EstimateDocument's page, turned into points by px(), and lines are
// spaced as a browser spaces them, so the two look the same. Two copies of the layout: a change to
// what the pages show or how goes here (and document.ts) and in EstimateDocument (its .tsx and
// .module.css).

#let d = json(bytes(sys.inputs.data))
#let g = d.g

/// CSS px (96 an inch) in points (72).
#let px(n) = n * 0.75pt

/// A "#rrggbb" color, or `other` for anything else.
#let hex(s, other) = if type(s) == str and s.match(regex("^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")) != none { rgb(s) } else { other }

#let INK = rgb("#0f2a35")
#let TEXT-2 = rgb("#4e6169")
#let TEXT-3 = rgb("#5f6f76")
#let RULE = rgb("#ecebe6")
#let ROW = rgb("#f1f0ec")
#let STRIP = rgb("#f6f5f1")
#let CELL = rgb("#dcdbd5")
#let color = hex(d.color, rgb("#1f4e79"))
#let on-color = hex(d.onColor, white)
#let text-color = hex(d.textColor, INK)

/// As in EstimateDocument: between the body's parts.
#let GAP = 20

/// Text with its line breaks.
#let lines(s) = s.split("\n").join(linebreak())

/// Words at `size` CSS px, their lines `lh` of the size apart, each line's words in its middle as a
/// browser puts them (Figtree is .95 of its size above the line and .25 below).
#let words(body, size: 12.5, lh: 1.45, ..style) = {
  let half = (lh - 1.2) / 2
  text(size: px(size), top-edge: (0.95 + half) * 1em, bottom-edge: -(0.25 + half) * 1em, ..style, body)
}

/// A paragraph of words; an empty one still takes its line.
#let t(body, size: 12.5, lh: 1.45, ..style) = if body == "" or body == none { block(height: px(size * lh)) } else { block(words(body, size: size, lh: lh, ..style)) }

/// The small capitals over a group ("Bill to", "Notes").
#let eyebrow(s) = t(upper(s), size: 10.5, weight: 700, tracking: px(10.5 * 0.12), fill: TEXT-3)

/// `s` in at most `n` lines `width` wide (`style` makes its paragraph), cut short with "…" past them, as a browser's line clamp does.
#let clamp(s, n, width, style) = context {
  let one = measure(style("x")).height
  let fits(x) = measure(block(width: width, style(x))).height <= n * one + 0.1pt
  if fits(s) { style(s) } else {
    let cs = s.clusters()
    let (lo, hi) = (0, cs.len())
    while lo < hi {
      let mid = calc.div-euclid(lo + hi + 1, 2)
      if fits(cs.slice(0, mid).join().trim() + "…") { lo = mid } else { hi = mid - 1 }
    }
    style(cs.slice(0, lo).join(default: "").trim() + "…")
  }
}

/// A contract's runs of words (document.ts richText): bold in ink, italic, underlined, struck through.
#let runs(rs) = rs.map(r => {
  let body = lines(r.t)
  if r.at("b", default: false) { body = text(weight: 700, fill: INK, body) }
  if r.at("i", default: false) { body = text(style: "italic", body) }
  if r.at("u", default: false) { body = underline(body) }
  if r.at("s", default: false) { body = strike(body) }
  body
}).join()

/// A picture at its size, shrunk (never grown) to fit `w` × `h` CSS px.
#let fit(p, w, h) = {
  let s = calc.min(1, w / p.width, h / p.height)
  image(p.path, width: px(p.width * s), height: px(p.height * s))
}

#set document(title: d.title, author: d.author)
#set text(font: d.font, size: px(12.5), fill: INK, lang: "en", hyphenate: false, overhang: false, top-edge: 0.95em, bottom-edge: -0.25em)
#set par(leading: 0pt, spacing: 0pt, justify: false)
#set block(spacing: 0pt)
#set table.cell(breakable: false)
// Vietnamese's letters with two marks (ễ, ặ, ị) in Noto Sans whole: Figtree has the letter under them
// (ê, ă), and Typst would draw that with the marks it can't find left off.
#show regex("[\u{1EA0}-\u{1EF9}]"): it => if d.font.first() == "Figtree" { text(font: "Noto Sans", it) } else { it }

/// "Page 2 of 3", in a box as wide as the widest number could be ("Page 888 of 888").
#let numbers = if d.footer.numbers {
  box(width: px(96), align(right, words(size: 10.5, lh: 1.2, fill: TEXT-3, context [Page #counter(page).display() of #counter(page).final().first()])))
}

#set page(
  width: px(d.page.width),
  height: px(d.page.height),
  margin: (top: px(d.page.top), bottom: px(d.page.bottom), x: px(d.page.x)),
  background: context {
    // On the pages after the first: who it's from and which document, small, with a rule under it.
    if here().page() > 1 {
      place(top + left, dx: px(g.box), dy: px(g.box), block(
        width: px(g.boxWidth),
        inset: (top: if g.fullSheet { px(g.margin) } else { 0pt }, x: px(g.pad), bottom: px(8)),
        stroke: (bottom: px(1) + RULE),
        grid(
          columns: (1fr, auto),
          column-gutter: px(16),
          layout(size => clamp(d.running, 1, size.width, s => t(s, size: 10.5, lh: 1.2, fill: TEXT-3))),
          words("continued", size: 10.5, lh: 1.2, fill: TEXT-3),
        ),
      ))
    }
    // Every page's foot: the business's own picture with "Page 2 of 3" over it, or the template's words and the page number.
    let own = d.footer.own
    if own != none {
      place(bottom + left, dx: px(g.box), dy: -px(g.box), block(width: px(g.boxWidth), {
        if numbers != none {
          block(inset: (x: px(g.pad)), align(right, numbers))
          v(px(4))
        }
        if own.picture != none { image(own.picture.path, width: 100%, height: px(own.height), fit: "stretch") } else { block(height: px(own.height)) }
      }))
    } else if d.footer.words != "" or numbers != none {
      place(bottom + left, dx: px(g.box + g.pad), dy: -px(g.margin), block(
        width: px(g.boxWidth - 2 * g.pad),
        inset: (top: px(10)),
        stroke: (top: px(2) + color),
        grid(
          columns: if numbers != none { (1fr, px(96)) } else { (1fr,) },
          column-gutter: px(16),
          t(lines(d.footer.words), size: 10.5, lh: 1.2, fill: TEXT-3),
          ..if numbers != none { (numbers,) },
        ),
      ))
    }
  },
)

// ---------------------------------------------------------------------------------------------
// The letterhead
// ---------------------------------------------------------------------------------------------

/// The logo `h` px tall at most, or the business's initials on its color.
#let mark(lh, h, w) = if lh.logo != none {
  block(height: px(h), align(horizon, fit(lh.logo, w, h)))
} else {
  block(width: px(50), height: px(50), radius: px(10), fill: color, align(center + horizon, words(lh.initials, size: 18, weight: 700, tracking: px(0.36), fill: on-color)))
}

/// The business's name and tagline, and its details on the right, at most 46% of the width.
#let beside(lh, left, banner) = {
  let quiet = if banner { on-color } else { TEXT-2 }
  let details = {
    set align(right)
    for l in lh.lines { t(l, size: 11.5, lh: 1.65, fill: quiet) }
    if lh.license != "" { t(lh.license, size: 11.5, lh: 1.65, fill: if banner { on-color } else { INK }, weight: if banner { 700 } else { 600 }) }
    if lh.insurer != "" { t(lh.insurer, size: 11.5, lh: 1.65, fill: quiet) }
    if lh.taxId != "" { t(lh.taxId, size: 11.5, lh: 1.65, fill: quiet) }
  }
  let name = {
    t(lh.name, size: 22, lh: 1.15, weight: 700, fill: if banner { on-color } else { text-color })
    if lh.tagline != "" {
      v(px(2))
      t(lh.tagline, size: 12, fill: quiet)
    }
  }
  layout(size => {
    let w = calc.min(measure(details).width, size.width * 0.46)
    grid(
      columns: (1fr, w),
      column-gutter: px(24),
      align: horizon,
      grid(columns: (auto, 1fr), column-gutter: px(14), align: horizon, left, name),
      block(width: w, details),
    )
  })
}

#let letterhead(lh) = {
  let sheet-top = if g.fullSheet { px(g.margin) } else { 0pt }
  if lh.style == "centered" {
    block(width: 100%, inset: (top: sheet-top, x: px(g.pad), bottom: px(18)), stroke: (bottom: px(1) + rgb("#e3e2dd")), {
      set align(center)
      mark(lh, 60, 240)
      v(px(6))
      t(lh.name, size: 24, lh: 1.15, weight: 700, tracking: px(0.24), fill: text-color)
      if lh.tagline != "" {
        v(px(6))
        t(upper(lh.tagline), size: 12, tracking: px(12 * 0.14), fill: TEXT-2)
      }
      if lh.line != "" {
        v(px(10))
        t(lh.line, size: 11.5, fill: TEXT-2)
      }
      let more = (lh.insurer, lh.taxId).filter(s => s != "")
      if lh.license != "" or more.len() > 0 {
        v(px(6))
        let license = if lh.license != "" { (text(fill: INK, weight: 600, lh.license),) } else { () }
        t((license + more).join(" · "), size: 11.5, fill: TEXT-2)
      }
      v(px(14))
      block(width: px(64), height: px(3), radius: px(2), fill: color)
    })
  } else if lh.style == "banner" {
    block(width: 100%, fill: color, inset: (y: px(22), x: px(if g.fullSheet { g.pad } else { 20 })), {
      let inner = if lh.logo != none { fit(lh.logo, 170, 44) } else { words(lh.initials, size: 18, weight: 700, fill: text-color) }
      let tile = context block(
        width: calc.max(measure(inner).width + px(20), px(56)),
        height: px(56),
        inset: (x: px(10), y: px(6)),
        radius: px(12),
        fill: white,
        align(center + horizon, inner),
      )
      beside(lh, tile, true)
    })
  } else {
    block(width: 100%, inset: (top: sheet-top, x: px(g.pad), bottom: px(22)), stroke: (bottom: px(3) + color), beside(lh, mark(lh, 56, 200), false))
  }
}

// The letterhead at the top of the content box (pulled up into the running header's room), the body's room under it.
#pad(top: -px(d.page.top - g.box), x: -px(g.pad), {
  let own = d.letterhead.own
  if own != none {
    block(height: px(own.height + 6), if own.picture != none { image(own.picture.path, width: 100%, height: px(own.height), fit: "stretch") })
  } else { letterhead(d.letterhead) }
})
#v(px(d.page.bodyTop))

// ---------------------------------------------------------------------------------------------
// Who it's for, what it is
// ---------------------------------------------------------------------------------------------

#grid(
  columns: (1fr, auto),
  column-gutter: px(24),
  {
    eyebrow(d.parties.eyebrow)
    v(px(5))
    t(d.parties.client, size: 14, weight: 600)
    for l in d.parties.lines { t(l, lh: 1.55, fill: TEXT-2) }
  },
  {
    set align(right)
    t(upper(d.parties.heading), size: 22, weight: 700, tracking: px(22 * 0.06), fill: text-color)
    for m in d.parties.meta { t(m, lh: 1.6, fill: TEXT-2) }
  },
)

#if d.strip != none {
  v(px(GAP))
  let items = if d.strip.title != "" { (text(weight: 700, d.strip.title),) } else { () }
  items += d.strip.facts.map(f => box(text(fill: TEXT-2, f)))
  block(width: 100%, fill: STRIP, radius: px(6), inset: (y: px(10), x: px(14)), words(items.join(h(px(18)))))
}

// "Your options": the options side by side, as tall as each other, kept together.
#if d.options.len() > 0 {
  v(px(GAP))
  block(breakable: false, {
    eyebrow("Your options")
    v(px(8))
    layout(size => {
      let n = d.options.len()
      let w = (size.width - (n - 1) * px(12)) / n
      let inner = w - px(24)
      let body(o) = {
        if o.tier != "" {
          box(fill: STRIP, radius: px(999), inset: (x: px(8), y: px(1)), words(upper(o.tier), size: 10, weight: 700, tracking: px(0.8), fill: TEXT-2))
          v(px(4))
        }
        t(o.name, size: 13, lh: 1.3, weight: 700)
        v(px(4))
        for h in o.highlights { clamp("• " + h, 2, inner, s => t(s, size: 11, lh: 1.5, fill: TEXT-2)) }
        if o.warranty != "" {
          v(px(4))
          clamp(o.warranty, 3, inner, s => t(s, size: 11, lh: 1.5, fill: TEXT-2))
        }
      }
      let total(o) = if o.total != none {
        v(px(4))
        t(o.total, size: 15, weight: 700, fill: text-color)
      }
      let tallest = calc.max(..d.options.map(o => measure(block(width: inner, { body(o); total(o) })).height))
      grid(
        columns: (1fr,) * n,
        column-gutter: px(12),
        ..d.options.map(o => block(
          width: 100%,
          stroke: if o.chosen { px(2) + color } else { px(1) + RULE },
          radius: px(8),
          clip: true,
          {
            if o.picture != none { image(o.picture.path, width: 100%, height: px(92), fit: "cover") } else { block(width: 100%, height: px(92), fill: hex(o.swatch, rgb("#66747a"))) }
            block(height: tallest + px(22), inset: (top: px(10), x: px(12), bottom: px(12)), {
              body(o)
              v(1fr)
              total(o)
            })
          },
        ))
      )
    })
  })
}

// ---------------------------------------------------------------------------------------------
// The lines and the totals
// ---------------------------------------------------------------------------------------------

#v(px(GAP))
#let head(s) = words(upper(s), size: 10.5, weight: 700, tracking: px(10.5 * 0.08), fill: TEXT-2)
// The head on every page the lines go on to, as the pages repeat their table's head; a row kept on one page.
#table(
  columns: (1fr, px(84), px(92), px(100)),
  inset: (x, y) => (left: if x == 0 { 0pt } else { px(10) }, right: 0pt, top: if y == 0 { 0pt } else { px(8) }, bottom: px(8)),
  stroke: (x, y) => (top: none, left: none, right: none, bottom: if y == 0 { px(1.5) + INK } else { px(1) + ROW }),
  align: (x, y) => if x == 0 { left + top } else { right + top },
  table.header(head("Description"), head("Qty"), head("Price"), head("Amount")),
  ..d.lines.map(l => (
    {
      t(l.name)
      if l.description != "" {
        v(px(1))
        t(l.description, size: 11.5, fill: TEXT-3)
      }
    },
    t(l.quantity, fill: TEXT-2),
    {
      // A line sold for less: its regular price crossed out above its price.
      if l.was != "" { block(strike(words(l.was, size: 11.5, fill: TEXT-3))) }
      t(l.price, fill: TEXT-2)
    },
    t(l.amount, weight: 600),
  )).flatten(),
)
#if d.lines.len() == 0 { block(inset: (y: px(14)), t("Nothing on it yet.", fill: TEXT-3)) }

// Subtotal down to the total, kept together; the amounts' column at least 110 px, flush right.
#v(px(GAP))
#block(breakable: false, for (i, r) in d.totals.enumerate() {
  if i > 0 { v(px(6)) }
  let grand = r.at("grand", default: false)
  let size = if grand { 15 } else { 13 }
  let strong = if grand { (weight: 700, fill: text-color) } else { (:) }
  grid(
    columns: (1fr, auto),
    column-gutter: px(24),
    align(right, t(r.label, size: size, ..((fill: TEXT-2) + strong))),
    context {
      let value = words(r.value, size: size, ..strong)
      box(width: calc.max(measure(value).width, px(110)), align(right, value))
    },
  )
})

// ---------------------------------------------------------------------------------------------
// Notes, terms, the contract and signatures
// ---------------------------------------------------------------------------------------------

#for (i, p) in d.notes.enumerate() {
  v(px(if i == 0 { GAP } else { 19.2 }))
  if i == 0 {
    block(sticky: true, eyebrow("Notes"))
    v(px(4))
  }
  t(lines(p), size: 12, lh: 1.6)
}

#for (i, p) in d.terms.enumerate() {
  v(px(if i == 0 { GAP } else { 17.6 }))
  if i == 0 {
    block(sticky: true, line(length: 100%, stroke: px(1) + RULE))
    v(px(14))
  }
  t(lines(p), size: 11, lh: 1.6, fill: TEXT-2)
}

/// The customer's initials on a section, or the box they go in.
#let initials(i) = {
  v(px(8))
  block(breakable: false, grid(
    columns: (1fr, auto, auto),
    column-gutter: px(10),
    align: bottom + right,
    [],
    words(if i.date != "" { "Initials · " + i.date } else { "Initials" }, size: 11, fill: TEXT-2),
    box(width: px(96), height: px(34), stroke: (bottom: px(1) + INK), if i.picture != none {
      let p = i.picture
      place(bottom + left, dx: px(6), dy: px(6), image(p.path, height: px(40), width: px(calc.min(84, 40 * p.width / p.height)), fit: "contain"))
    }),
  ))
}

/// A contract section: its title, its paragraphs, lists, quotes and tables, and the box for the customer's initials.
#let section(s) = {
  v(px(18))
  if s.title != "" { block(sticky: true, t(s.title, lh: 1.4, weight: 700)) }
  for b in s.blocks {
    v(px(b.top))
    if b.kind == "p" {
      t(runs(b.runs), size: 11.5, lh: 1.6, fill: TEXT-2)
    } else if b.kind == "h" {
      block(sticky: true, t(runs(b.runs), size: 11.5, lh: 1.5, weight: 700))
    } else if b.kind == "li" {
      grid(
        columns: (px(22), 1fr),
        align(right, pad(right: px(6), words(b.marker, size: 11.5, lh: 1.6, fill: TEXT-2))),
        t(runs(b.runs), size: 11.5, lh: 1.6, fill: TEXT-2),
      )
    } else if b.kind == "quote" {
      block(width: 100%, inset: (y: px(2), left: px(12)), stroke: (left: px(3) + RULE), t(runs(b.runs), size: 11.5, lh: 1.6, fill: TEXT-2))
    } else if b.kind == "hr" {
      line(length: 100%, stroke: px(1) + RULE)
    } else if b.kind == "table" {
      block(width: 100%, stroke: (top: px(1) + CELL, left: px(1) + CELL), for row in b.rows {
        block(breakable: false, grid(
          columns: row.cells.map(c => c.span / b.columns * 100%),
          inset: (x: px(8), y: px(5)),
          stroke: (right: px(1) + CELL, bottom: px(1) + CELL),
          ..row.cells.map(c => grid.cell(
            fill: if c.head { STRIP } else { none },
            t(runs(c.runs), size: 11, lh: 1.5, ..if c.head { (weight: 700, fill: INK) } else { (fill: TEXT-2) }),
          )),
        ))
      })
    }
  }
  if s.initials != none { initials(s.initials) }
}

#for s in d.sections { section(s) }

// The signature lines, kept together.
#if d.signatures != none {
  let sig = d.signatures
  v(px(GAP))
  block(breakable: false, {
    if sig.intro != "" {
      t(sig.intro, size: 11.5, fill: TEXT-2)
      v(px(4))
    }
    v(px(18))
    grid(
      columns: (1fr,) * sig.lines.len(),
      column-gutter: px(36),
      ..sig.lines.map(l => {
        block(width: 100%, height: px(56), stroke: (bottom: px(1) + INK), {
          if l.picture != none {
            let p = l.picture
            place(bottom + left, dy: px(10), image(p.path, height: px(64), width: px(calc.min(260, 64 * p.width / p.height)), fit: "contain"))
          }
          if l.date != "" { place(bottom + right, dy: -px(5), words(l.date, size: 12)) }
        })
        v(px(6))
        grid(columns: (1fr, auto), t(l.label, size: 11, fill: TEXT-2), if sig.dates { t("Date", size: 11, fill: TEXT-2) })
        v(px(2))
        t(l.name, size: 12, weight: 600)
      })
    )
  })
}

// An estimate's terms, on pages of their own after the signatures.
#if d.termSections.len() > 0 {
  pagebreak()
  block(sticky: true, width: 100%, inset: (bottom: px(8)), stroke: (bottom: px(2) + color), t("Terms and conditions", size: 17, lh: 1.3, weight: 700, fill: text-color))
  for s in d.termSections { section(s) }
}
