#html
// Pixel Jam - a weekend game jam event site written in Volt.
// Pages: Jam (live countdown and schedule), Sign up (team form) and
// Teams (everyone who signed up on this device).

// Brand, rule of three:
//   Cartridge yellow  #FFD23F  main   - the page
//   Screen black      #14110F  ink    - text
//   Controller blue   #2A5BD7  accent - buttons
theme "#FFD23F", "#14110F", "#2A5BD7"

## @import url('https://fonts.googleapis.com/css2?family=Silkscreen:wght@400;700&family=IBM+Plex+Sans:wght@400;600;700&display=swap');
## body { font-family: 'IBM Plex Sans', system-ui, sans-serif; line-height: 1.5; }
## h1 { font-family: 'Silkscreen', monospace; font-size: clamp(2.1em, 9vw, 3.2em); margin: 0; line-height: 1; }
## h2, .volt-menu a { font-family: 'Silkscreen', monospace; font-weight: 400; }
## button { font-weight: 700; }
## .sub { font-size: 1.15em; margin: 8px 0 20px; max-width: 40ch; }
## .volt-show { font-family: 'Silkscreen', monospace; font-size: clamp(1.3em, 5vw, 1.9em); white-space: nowrap; margin: 6px 0 4px; }
## .when { font-weight: 600; }
## table.plan { border-collapse: collapse; width: 100%; }
## table.plan td { padding: 9px 10px; border-top: 2px solid #14110F; vertical-align: top; }
## table.plan td:first-child { font-weight: 700; white-space: nowrap; width: 1%; }
## .volt-card { border: 2px solid #14110F; box-shadow: 4px 4px 0 #14110F; border-radius: 6px; }
## .small { font-size: .9em; opacity: .75; }

let kickoff = "2027-02-19T18:00:00"
let jamName = "Pixel Jam #4"

Team = type { name: string, email: string, people: int, engine: string, firstJam: bool }
let teams = saved("teams", [])

let teamName = ""
let email = ""
let people = 2
let engine = "Volt"
let firstJam = false
let agreed = false

fn two(n) {
  if n < 10 { return "0" + text(n) }
  return text(n)
}

fn countdown() {
  let s = secondsUntil(kickoff)
  if s == 0 { return "We're jamming!" }
  let days = s / 86400
  let hours = (s % 86400) / 3600
  let mins = (s % 3600) / 60
  return text(days) + "d " + two(hours) + "h " + two(mins) + "m " + two(s % 60) + "s"
}

fn plural(n, word) {   // 1 team, 2 teams
  if n == 1 { return "1 " + word }
  return text(n) + " " + word + "s"
}

fn emailLooksOk(e) {
  let at = split(e, "@")
  return length(at) == 2 and length(at[0]) > 0 and contains(at[1], ".")
}

title "Pixel Jam"
html "<p class='sub'>48 hours, one secret theme, as many bugs as you can call features. Friday 19 to Sunday 21 February 2027.</p>"
menu "Jam", "Sign up", "Teams"

// =========================================================
page "Jam" {
  row {
    card {
      html "<div class='when'>Kick-off in</div>"
      show countdown()
      if secondsUntil(kickoff) == 0 {
        print "The theme is: SMALL WORLD. Go go go."
      } else {
        print "The theme is revealed at kick-off. No, we won't tell you early. Yes, even if you ask nicely."
      }
      button "Sign up your team" { go "Sign up" }
    }
    card {
      heading "The weekend"
      html "<table class='plan'><tr><td>Fri 6pm</td><td>Doors, pizza, theme reveal</td></tr><tr><td>Fri 7pm</td><td>Jamming starts</td></tr><tr><td>Sat 1pm</td><td>Playtest swap: trade builds with another team</td></tr><tr><td>Sun 4pm</td><td>Pencils down, upload your build</td></tr><tr><td>Sun 5pm</td><td>Show and tell, awards for Most Fun and Best Bug</td></tr></table>"
    }
  }
  heading "Good to know"
  print "Any engine is fine, even paper. Teams of 1 to 4. First jam? Tick the box when you sign up and a mentor will come say hi on Friday."
  print "Bring a laptop and a charger. We bring chairs, snacks, Wi-Fi and a lot of extension cables."
}

// a live clock: once a second, only while the Jam page is showing
every 1s {
  if currentPage() == "Jam" {
    show countdown()
  }
}

// =========================================================
page "Sign up" {
  heading "Sign up your team"
  row {
    card {
      field teamName "Team name"
      field email "Contact email" email
      slider people "People on the team" from 1 to 4
      choose engine "Engine" from ["Volt", "Godot", "Unity", "Scratch", "Something else"]
      checkbox firstJam "It's our first game jam"
      checkbox agreed "We'll follow the code of conduct: be kind, credit what you borrow, no hateful content"
      button "Join the jam" {
        if trim(teamName) == "" {
          tell "Your team needs a name. Even 'Team Name' counts."
        } else if not emailLooksOk(trim(email)) {
          tell "That email doesn't look right. We only use it to send the theme and the upload link."
        } else if not agreed {
          tell "Please tick the code of conduct box first."
        } else if confirm "Sign up " + trim(teamName) + " (" + text(people) + " people, " + engine + ")?" {
          add Team { name: trim(teamName), email: trim(email), people: people, engine: engine, firstJam: firstJam } to teams
          save "teams", teams
          teamName = ""
          email = ""
          agreed = false
          firstJam = false
          people = 2
          go "Teams"
        }
      }
    }
    card {
      heading "What happens next"
      print "You'll appear on the Teams page straight away."
      print "This is a demo site: sign-ups are saved in this browser only and no email is sent."
    }
  }
}

// =========================================================
page "Teams" {
  heading "Who's jamming"
  if length(teams) == 0 {
    print "No teams yet. Be the first, it's a great look."
    button "Sign up" { go "Sign up" }
  } else {
    let total = 0
    for each t in teams { total += t.people }
    show plural(length(teams), "team") + " · " + plural(total, "jammer")
    row 3 {
      for each t in teams {
        card {
          heading t.name
          print text(t.people) + " people · " + t.engine
          if t.firstJam {
            print "First jam - mentor on the way"
          }
          button "Remove" {
            if confirm "Remove " + t.name + " from the jam?" {
              let i = 0
              while i < length(teams) {
                if teams[i].name == t.name { remove teams[i] } else { i += 1 }
              }
              save "teams", teams
              go "Teams"
            }
          }
        }
      }
    }
  }
}

html "<p class='small'>Pixel Jam is run by volunteers. Questions: ask at the front desk on Friday.</p>"
