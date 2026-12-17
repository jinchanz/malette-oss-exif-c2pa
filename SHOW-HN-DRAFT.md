# Show HN: A zero-dependency JPEG, PNG and WebP metadata cleaner

A photo can carry a precise location. A generated PNG can carry the prompt and workflow that produced it. I wanted to see which bytes contain that information before sharing a file.

I built a small ES module that runs locally in a browser or in Node.js. It walks the file structure, reports the fields it recognizes and copies the encoded image data into a new file. You can keep the color profile or remove it too.

The [interactive example](https://malette.app/exif-cleaner/) shows the idea. You can also run the demo from the repository with `npm run demo`. Try the synthetic JPEG, filter for GPS and inspect the byte map before cleaning it.

One tradeoff is orientation. A viewer may rotate a photo based on an EXIF tag. Removing that tag can change how the picture looks even when the compressed image bytes match exactly. There is also a provenance tradeoff. Cleaning discards embedded C2PA records. The inspector only reports markers and does no signature verification.

I'd be interested in examples of unusual container layouts, such as multi-picture JPEGs or uncommon progressive scan markers. The cleaner walks each JPEG scan individually so metadata segments between progressive scans and embedded JFIF/JFXX thumbnails are stripped (retaining validated ICC profiles by default unless disabled) while entropy-coded scan bytes stay untouched.

MIT licensed. Run `npm test` to check the binary fixtures.
