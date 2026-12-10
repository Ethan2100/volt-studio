// A to-do list: type a task, add it, tick it off, and it is remembered next time.
#html
theme "#F4EFE6", "#2B2B2B", "#3A6EA5"
title "Todo"
let items = saved("todo", [])
let draft = ""
page "Tasks" {
  field draft "New task"
  button "Add" {
    if trim(draft) != "" {
      add draft to items
      draft = ""
      save "todo", items
      go "Tasks"
    }
  }
  let i = 0
  while i < length(items) {
    print (i + 1) + ". " + items[i]
    i += 1
  }
  button "Clear all" {
    if confirm "Delete every task?" {
      items = []
      save "todo", items
      go "Tasks"
    }
  }
}
