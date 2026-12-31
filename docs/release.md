# Tiny Grand

## Host the player

Serve `index.html` and `samples/` together over HTTPS or on localhost. The player includes the interface and engine.

The player loads middle C first, then the rest of the 5.74 MB bank in the background. You can play immediately. The player uses synth until the first recording is ready.

## Use the library

For your own interface, serve `dist/` and `samples/` side by side. The ES module includes the engine and ships with TypeScript declarations.

```html
<button>Play middle C</button>
<a href="./samples/credits.txt">Piano and reverb credits (CC BY 4.0)</a>
<script type="module">
  import { Piano } from "./dist/index.js";

  const piano = new Piano();
  document.querySelector("button").onclick = () => piano.playNote(60);
</script>
```

For synthesized sound only, use `new Piano({ synthOnly: true })`. You can then omit the samples directory and the sample credits link.

## Updates and credits

Deploy the player and samples together. Use a versioned directory or invalidate caches when updating.

Keep [LICENSE](LICENSE) with the engine and [the credits](samples/credits.txt) with the samples. See [NOTICE](NOTICE) for attribution and the [API guide](https://github.com/dohyeondk/tiny-grand/blob/main/docs/api.md) for more examples.
