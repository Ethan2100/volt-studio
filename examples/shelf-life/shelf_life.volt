#html
// Shelf Life - a second-hand bookshop website written in Volt.
// Pages: Shelves (search and filter as you type), My list (saved in this
// browser), and Visit (opening hours plus a form to hold a book).

// Brand, rule of three:
//   Library green  #1E3A2F  main   - the page
//   Old paper      #F1E9DA  ink    - text
//   Brass lamp     #E0A526  accent - buttons and highlights
theme "#1E3A2F", "#F1E9DA", "#E0A526"

## @import url('https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700&family=Atkinson+Hyperlegible:wght@400;700&display=swap');
## body { font-family: 'Atkinson Hyperlegible', system-ui, sans-serif; line-height: 1.55; }
## h1, h2, h3, .volt-menu a, button { font-family: 'Bricolage Grotesque', system-ui, sans-serif; }
## h1 { font-size: 3em; margin: 0; letter-spacing: -0.02em; }
## .lede { max-width: 46ch; opacity: .85; margin: 4px 0 20px; }
## .book { display: grid; grid-template-columns: 74px 1fr; gap: 16px; align-items: start; }
## .spine { height: 108px; border-radius: 3px 6px 6px 3px; box-shadow: inset 6px 0 0 rgba(0,0,0,.18); display: flex; align-items: flex-end; padding: 8px; font: 700 11px/1.2 'Bricolage Grotesque', sans-serif; color: rgba(255,255,255,.92); }
## .book h3 { margin: 0; font-size: 1.15em; }
## .meta { font-size: .9em; opacity: .75; }
## .price { color: #E0A526; font-weight: 700; }
## .tag { display: inline-block; font-size: .8em; padding: 1px 8px; border: 1px solid rgba(241,233,218,.35); border-radius: 4px; margin-right: 6px; }
## .volt-show { font-weight: 700; color: #E0A526; margin: 6px 0 0; }
## .hours td { padding: 3px 18px 3px 0; }
## .foot { opacity: .6; font-size: .85em; margin-top: 30px; }

Book = type { title: string, author: string, genre: string, price: int, state: string, colour: string }
let books = [
  Book { title: "Things Fall Apart", author: "Chinua Achebe", genre: "Novels", price: 450, state: "Good", colour: "#8C3B2E" },
  Book { title: "The River Between", author: "Ngugi wa Thiong'o", genre: "Novels", price: 380, state: "Worn but loved", colour: "#3D6B8C" },
  Book { title: "Pride and Prejudice", author: "Jane Austen", genre: "Classics", price: 300, state: "Like new", colour: "#6E4A7E" },
  Book { title: "Frankenstein", author: "Mary Shelley", genre: "Classics", price: 280, state: "Good", colour: "#2F2F2F" },
  Book { title: "The Time Machine", author: "H. G. Wells", genre: "Sci-fi", price: 250, state: "Good", colour: "#5B7F3A" },
  Book { title: "Kindred", author: "Octavia E. Butler", genre: "Sci-fi", price: 520, state: "Like new", colour: "#A65E2E" },
  Book { title: "Unbowed", author: "Wangari Maathai", genre: "Life stories", price: 600, state: "Good", colour: "#2E7D5B" },
  Book { title: "Long Walk to Freedom", author: "Nelson Mandela", genre: "Life stories", price: 650, state: "Worn but loved", colour: "#7A5C2E" },
  Book { title: "A Brief History of Time", author: "Stephen Hawking", genre: "Ideas", price: 480, state: "Good", colour: "#1F4E79" },
  Book { title: "The Little Prince", author: "Antoine de Saint-Exupery", genre: "Children", price: 220, state: "Like new", colour: "#C4892E" }
]
let genres = ["All", "Novels", "Classics", "Sci-fi", "Life stories", "Ideas", "Children"]

let search = ""
let genre = "All"
let myList = saved("myList", [])
let readOnes = saved("readOnes", [])

let holdName = ""
let holdContact = ""
let holdBook = "Things Fall Apart"
let holdDay = "Saturday"
let holds = saved("holds", [])

fn matches(b) {
  let q = lower(trim(search))
  let inGenre = genre == "All" or b.genre == genre
  let inText = q == "" or contains(lower(b.title), q) or contains(lower(b.author), q)
  return inGenre and inText
}

fn countMatches() {
  let n = 0
  for each b in books {
    if matches(b) { n += 1 }
  }
  return n
}

fn titles() {
  let t = []
  for each b in books { add b.title to t }
  return t
}

// the cover and words for one book, as one piece of HTML
// (only our own book data goes in here - never anything a visitor typed)
fn bookHtml(b) {
  return "<div class='book'><div class='spine' style='background:" + b.colour + "'>" + b.genre + "</div><div><h3>" + b.title + "</h3><div class='meta'>" + b.author + "</div><span class='tag'>" + b.state + "</span><span class='price'>KSh " + text(b.price) + "</span></div></div>"
}

fn removeFrom(things, item) {
  let i = 0
  while i < length(things) {
    if things[i] == item { remove things[i] } else { i += 1 }
  }
}

title "Shelf Life"
html "<p class='lede'>Second-hand books with first-hand opinions. Every copy here has been read at least once, usually on a bus.</p>"
menu "Shelves", "My list", "Visit"

// =========================================================
page "Shelves" {
  row {
    field search "Search titles or authors" {
      go "Shelves"
    }
    choose genre "Shelf" from genres {
      go "Shelves"
    }
  }
  show text(countMatches()) + " of " + text(length(books)) + " books"

  row 2 {
    for each b in books {
      if matches(b) {
        card {
          html bookHtml(b)
          if contains(myList, b.title) {
            button "On your list - remove" {
              removeFrom(myList, b.title)
              save "myList", myList
              go "Shelves"
            }
          } else {
            button "Add to my list" {
              add b.title to myList
              save "myList", myList
              go "Shelves"
            }
          }
        }
      }
    }
  }
  if countMatches() == 0 {
    print "Nothing on that shelf matches. Try fewer words, or ask us at the till: we have boxes we haven't unpacked."
  }
}

// =========================================================
page "My list" {
  heading "Books you want to read"
  if length(myList) == 0 {
    print "Your list is empty. Add books from the Shelves page and they'll wait here, even if you close the browser."
    button "Browse the shelves" { go "Shelves" }
  } else {
    show text(length(readOnes)) + " read so far"
    for each t in myList {
      card {
        heading t
        if contains(readOnes, t) {
          button "Read - undo" {
            removeFrom(readOnes, t)
            save "readOnes", readOnes
            go "My list"
          }
        } else {
          button "Mark as read" {
            add t to readOnes
            save "readOnes", readOnes
            go "My list"
          }
        }
        button "Hold this copy" {
          holdBook = t
          go "Visit"
        }
      }
    }
  }
}

// =========================================================
page "Visit" {
  row {
    card {
      heading "Find us"
      print "Upstairs at 22 Moi Avenue, above the shoe repair. Look for the green door and the cat who works here."
      html "<table class='hours'><tr><td>Mon to Fri</td><td>10am to 7pm</td></tr><tr><td>Saturday</td><td>9am to 6pm</td></tr><tr><td>Sunday</td><td>Closed (we're reading)</td></tr></table>"
    }
    card {
      heading "Hold a book"
      print "We'll keep it behind the till for three days."
      choose holdBook "Book" from titles()
      field holdName "Your name"
      field holdContact "Phone or email"
      choose holdDay "Picking it up on" from ["Monday", "Wednesday", "Friday", "Saturday"]
      button "Hold it for me" {
        if trim(holdName) == "" or trim(holdContact) == "" {
          tell "We need a name and a way to reach you."
        } else if confirm "Hold " + holdBook + " for " + trim(holdName) + " until " + holdDay + "?" {
          add holdBook + " - " + trim(holdName) + " (" + holdDay + ")" to holds
          save "holds", holds
          tell "Done. It's yours until " + holdDay + ". Bring a bag, the cat likes to sit on books."
          holdName = ""
          holdContact = ""
          go "Visit"
        }
      }
      if length(holds) > 0 {
        html "<div class='meta'>Holds made on this device:</div>"
        for each h in holds {
          print h
        }
      }
    }
  }
}

html "<p class='foot'>Shelf Life · holds are a demo and are saved in this browser only.</p>"
