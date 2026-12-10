// A three-page site with a menu, cards, a form, slider and popups
#html
theme "#F4EFE6", "#2B2B2B", "#3A6EA5"
title "Mini Site"
menu "Home", "About", "Contact"
let name = ""
let ok = false
let volume = 5
page "Home" {
  heading "Welcome"
  row 2 {
    card { print "One" }
    card { print "Two" }
  }
  button "Go to contact" { go "Contact" }
}
page "About" { heading "About" print "Made with Volt" }
page "Contact" {
  field name "Name"
  checkbox ok "Subscribe"
  slider volume "Volume" from 0 to 10
  button "Send" {
    if trim(name) == "" { tell "Add a name" } else if confirm "Send as " + name + "?" { print "Sent!" }
  }
}
print "footer"
