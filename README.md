# Semantic Prompt Language (SPL) v5

SPL is:
* programming language particularly easy for LLMs to generate 
* natural language to SPL converter
* deterministic runtime with full effects sandboxing and auditing 

## Why it exists 

Harnesses give full control of the tools to the model. Due to high variability 
you are not guaranteed to get same results on consecutive workflow runs. 

SPL solves this problem by compiling the natural language workflow to code  -
once this step is done each step runs exactly the same.

When you run harness you have either allow all tools usage or click through 
permissions each time model wants to do something with the tool.

SPL allows to limit access to all tools up front. Since you have access to 
generated code, you know exactly which tools the model will use and give 
appropirate permissions to them.

## Syntax sample 

```text
module number_utilities;

pub fn is_prime(value: Int) -> Bool {
  if value < 2 {
    return false;
  }
  let mut divisor: Int = 2;
  loop {
    if divisor * divisor > value {
      break;
    }
    if value % divisor == 0 {
      return false;
    }
    divisor = divisor + 1;
  }
  return true;
}

pub fn closest_prime(number: Int) -> Int {
  if number < 2 {
    let mut candidate: Int = 2;
    loop {
      if is_prime(candidate) {
        return candidate;
      }
      candidate = candidate + 1;
    }
  }
  let mut distance: Int = 0;
  loop {
    let lower: Int = number - distance;
    let upper: Int = number + distance;
    if lower >= 2 and is_prime(lower) {
      return lower;
    }
    if is_prime(upper) {
      return upper;
    }
    distance = distance + 1;
  }
}

fn double(number: Int) -> Int {
  return number * 2;
}
```

## Usage 

Install locally:

```bash 
npm install 
npm run build
npm link
```

Run commands:

```bash
spl translate ./examples/numbers/catalog.toml
spl run ./examples/numbers/workflow.spl -c ./examples/numbers/catalog.toml
```

## Editors

Install vscode syntax coloring:

```bash
npm run install:vscode
```

## Contributing

This repository is Apache 2.0 License. 

The help is needed for discovering corner cases, thorough testing 
and implementing new functionality.

If you have anything on your mind, just raise Issue or PR.