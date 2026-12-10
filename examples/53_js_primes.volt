// Finds the prime numbers below 30 with a function, a loop and a list (JavaScript).
#js
fn isPrime(n) {
  if n < 2 { return false }
  let i = 2
  while i * i <= n {
    if n % i == 0 { return false }
    i += 1
  }
  return true
}
let found = []
let n = 0
while n < 30 {
  if isPrime(n) { add n to found }
  n += 1
}
print join(found, ",")
