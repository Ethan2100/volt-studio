#html
// Cuppa Joy - a small coffee shop website written in Volt.
// Three pages for customers (Home, Order, Your details) plus a staff page
// behind a PIN. Press Run (or F5) in Volt Studio, or open the finished
// cuppa_joy/index.html in any browser.

// ---- Brand: three colours (rule of three) and one typeface ----
//   Warm Oat   #E8D9BF  main   - the page itself
//   Espresso   #2B1B12  ink    - text and outlines
//   Cherry     #B23A48  accent - buttons and the things to press
theme "#E8D9BF", "#2B1B12", "#B23A48"

## @import url('https://fonts.googleapis.com/css2?family=Fredoka:wght@500;600&family=Nunito+Sans:wght@400;600;700&display=swap');
## body { font-family: 'Nunito Sans', system-ui, sans-serif; line-height: 1.5; }
## h1, h2, .volt-menu a, button { font-family: 'Fredoka', 'Trebuchet MS', sans-serif; }
## h1 { font-size: 2.6em; margin: 0 0 2px; letter-spacing: -0.01em; }
## .tagline { font-size: 1.15em; max-width: 34ch; margin: 0 0 18px; }
## .price { font-family: 'Fredoka', sans-serif; font-size: 1.2em; font-weight: 600; color: #B23A48; }
## .small { font-size: .9em; opacity: .78; }
## .volt-show { font-family: 'Fredoka', sans-serif; font-size: 1.35em; font-weight: 600; margin: 16px 0 6px; }
## .volt-card h3 { margin: 0 0 4px; font-family: 'Fredoka', sans-serif; font-size: 1.3em; }
## .volt-card .volt-picture { background: #F3EADB; border-radius: 12px; }
## .ready { color: #2E6B3F; font-weight: 700; }
## .staff-link a { color: inherit; opacity: .6; font-size: .85em; }

// ---- The menu: one list per column, same order everywhere ----
let drinks = ["Cappuccino", "Mocha", "Americano", "Latte", "Espresso"]
let prices = [320, 360, 250, 330, 200]
let pictures = ["cappuccino.svg", "mocha.svg", "americano.svg", "latte.svg", "espresso.svg"]
let blurbs = [
  "Espresso under a thick hat of milk foam. The classic.",
  "Chocolate, espresso and steamed milk. Dessert that counts as coffee.",
  "Espresso stretched with hot water. Strong, simple, no fuss.",
  "Mostly milk, a little espresso, very easy to like.",
  "One small, serious shot. For people with places to (not) be."
]

// ---- What the customer is putting together ----
let coffee = "Cappuccino"
let cup = "Ceramic mug (sit in)"
let size = "Medium"
let howMany = 1
let oatMilk = false
let extraShot = false

let name = ""
let phone = ""
let notes = ""
let pay = "At the counter"
let tip = 10
let placed = false
let picked = false     // has the customer built a coffee on the Order page yet?
let lastNo = 0

// ---- Orders this browser has taken (kept with save / saved) ----
Order = type { no: int, name: string, phone: string, item: string, notes: string, pay: string, tip: int, total: int, time: string, ready: bool }
let orders = saved("orders", [])
let nextNo = saved("nextNo", 101)

let staffPin = ""
let staffIn = false

// ---- Working out the price ----
fn basePrice(drink) {
  let i = 0
  while i < length(drinks) {
    if drinks[i] == drink {
      return prices[i]
    }
    i += 1
  }
  return 0
}

fn eachPrice() {
  let each = basePrice(coffee)
  if size == "Small" { each -= 40 }
  if size == "Large" { each += 60 }
  if oatMilk { each += 50 }
  if extraShot { each += 60 }
  if cup == "Bring your own cup" { each -= 20 }
  return each
}

fn subtotal() {
  return eachPrice() * howMany
}

fn tipAmount() {
  return (subtotal() * tip + 50) / 100   // rounded to the nearest shilling
}

fn total() {
  return subtotal() + tipAmount()
}

fn ksh(n) {
  return "KSh " + text(n)
}

fn describe() {
  let d = text(howMany) + " x " + size + " " + coffee
  if oatMilk { d = d + ", oat milk" }
  if extraShot { d = d + ", extra shot" }
  return d + " - " + cup
}

// ---- Above every page ----
title "Cuppa Joy"
html "<p class='tagline'>Your official excuse to avoid responsibilities for an hour.</p>"
menu "Home", "Order", "Your details"

// =========================================================
page "Home" {
  row {
    card {
      picture "hero.svg", "A big mug of coffee next to a sign saying back in 1 hour"
    }
    card {
      heading "Sit down. Stay a while."
      print "Small batch coffee, roasted every Monday, poured by people who are also avoiding something."
      print "Open every day, 7am to 7pm. Free Wi-Fi, slow music, no laptops judged."
      button "Buy a coffee" {
        go "Order"
      }
    }
  }

  heading "On the menu"
  row 3 {
    for each d in drinks {
      card {
        picture pictures[indexOf(d)], "A " + lower(d)
        html "<h3>" + d + "</h3>"
        print blurbs[indexOf(d)]
        html "<div class='price'>" + ksh(basePrice(d)) + "</div>"
        button "Buy " + article(d) + " " + d {
          coffee = d
          go "Order"
        }
      }
    }
  }
}

// =========================================================
page "Order" {
  heading "Build your coffee"
  row {
    card {
      choose coffee "Coffee" from drinks {
        show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      }
      choose size "Size" from ["Small", "Medium", "Large"] {
        show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      }
      html "<div class='small'>Small 250 ml (-40) · Medium 350 ml · Large 450 ml (+60)</div>"
      choose cup "Cup" from ["Ceramic mug (sit in)", "Paper cup (take away)", "Bring your own cup"] {
        show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      }
      html "<div class='small'>Bring your own cup and we take KSh 20 off.</div>"
    }
    card {
      checkbox oatMilk "Oat milk (+KSh 50)" {
        show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      }
      checkbox extraShot "Extra shot (+KSh 60)" {
        show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      }
      slider howMany "How many" from 1 to 6 {
        show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      }
      show "Each: " + ksh(eachPrice()) + "   ·   Subtotal: " + ksh(subtotal())
      button "Place order" {
        if confirm "Order " + describe() + " for " + ksh(subtotal()) + "?" {
          picked = true
          go "Your details"
        }
      }
    }
  }
}

// =========================================================
page "Your details" {
  if placed {
    heading "Thank you, " + name + "!"
    card {
      html "<h3>Order #" + text(lastNo) + "</h3>"
      print describe()
      print "Payment: " + pay
      print "Tip: " + text(tip) + "% (" + ksh(tipAmount()) + ")"
      html "<div class='price'>Total " + ksh(total()) + "</div>"
      print "We'll call your name when it's ready. Go on, ignore your inbox."
    }
    if pay != "At the counter" {
      print "Online payment isn't connected in this demo, so nothing was charged. Please pay at the counter when you collect."
    }
    button "Order something else" {
      placed = false
      picked = false
      notes = ""
      go "Order"
    }
  } else if not picked {
    heading "Nothing in your cup yet"
    print "Build your coffee first, then come back here to tell us who it's for."
    button "Build your coffee" {
      go "Order"
    }
  } else {
    heading "Who's it for?"
    row {
      card {
        field name "Your name"
        field phone "Phone number" phone
        field notes "Anything we should know? (optional)" long
        choose pay "Payment" from ["Online (M-Pesa or card)", "At the counter"]
        html "<div class='small'>Paying online would hand you over to M-Pesa or a card page. This demo only records your choice.</div>"
      }
      card {
        html "<div class='small'>Your order</div>"
        print describe()
        slider tip "Tip for the team (%)" from 0 to 25 {
          show "Total " + ksh(total()) + " (tip " + ksh(tipAmount()) + ")"
        }
        show "Total " + ksh(total()) + " (tip " + ksh(tipAmount()) + ")"
        button "Confirm order" {
          if trim(name) == "" {
            tell "Please add your name so we know who to call."
          } else if length(digitsOf(phone)) < 9 {
            tell "That phone number looks too short. We only use it if your order gets lost."
          } else if confirm "Send order for " + trim(name) + ", " + ksh(total()) + "?" {
            name = trim(name)
            lastNo = nextNo
            add Order { no: nextNo, name: name, phone: phone, item: describe(), notes: trim(notes), pay: pay, tip: tip, total: total(), time: clock(), ready: false } to orders
            nextNo += 1
            save "orders", orders
            save "nextNo", nextNo
            placed = true
            go "Your details"
          }
        }
      }
    }
  }
}

// =========================================================
// Staff only: not in the menu. Reach it from the small link at the bottom.
page "Staff" {
  heading "Staff counter"
  if not staffIn {
    print "Enter the counter PIN to see today's orders."
    field staffPin "PIN" secret
    button "Open orders" {
      if staffPin == "2580" {
        staffIn = true
        staffPin = ""
        go "Staff"
      } else {
        tell "That PIN isn't right."
      }
    }
    html "<p class='small'>Honest note: this PIN only keeps the order list off the customer screen. It lives inside the page, so it is not real security, and orders are stored in this browser only. A real shop would put orders and staff logins on a server.</p>"
  } else {
    if length(orders) == 0 {
      print "No orders yet. Enjoy the quiet."
    }
    for each o in orders {
      card {
        // customer text goes through print, never html, so a name can't sneak code onto the page
        html "<h3>#" + text(o.no) + "</h3>"
        print "For " + o.name + " · " + o.phone
        print o.item
        if o.notes != "" {
          print "Note: " + o.notes
        }
        print o.time + " · " + o.pay + " · " + ksh(o.total)
        if o.ready {
          html "<div class='ready'>Ready - called out</div>"
        } else {
          button "Mark #" + text(o.no) + " ready" {
            o.ready = true
            save "orders", orders
            go "Staff"
          }
        }
      }
    }
    row {
      button "Clear finished orders" {
        if confirm "Remove every order marked ready?" {
          let i = 0
          while i < length(orders) {
            if orders[i].ready {
              remove orders[i]
            } else {
              i += 1
            }
          }
          save "orders", orders
          go "Staff"
        }
      }
      button "Lock" {
        staffIn = false
        go "Home"
      }
    }
  }
}

// ---- Below every page ----
html "<p class='small staff-link'>Cuppa Joy · 14 Kimathi Street · <a href='#staff'>Staff</a></p>"

// small helpers used above
fn indexOf(drink) {
  let i = 0
  while i < length(drinks) {
    if drinks[i] == drink { return i }
    i += 1
  }
  return 0
}

fn article(word) {   // "a Mocha" but "an Espresso"
  if contains("AEIOU", part(word, 0, 1)) { return "an" }
  return "a"
}

fn digitsOf(t) {
  let out = ""
  let i = 0
  while i < length(t) {
    if contains("0123456789", t[i]) { out = out + t[i] }
    i += 1
  }
  return out
}
