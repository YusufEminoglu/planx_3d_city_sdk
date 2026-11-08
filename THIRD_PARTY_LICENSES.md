# Third-party software bundled with planx-3d-city

The package ships the PlanX 3D City web viewer under `src/planx_3d_city/viewer/`.
The viewer's own code and textures are covered by this project's MIT license
(`LICENSE`). It also bundles the following JavaScript libraries, unmodified,
under `viewer/assets/vendor/`. Each folder contains the library's license file.

| Library | Version | License | Copyright | Folder |
|---|---|---|---|---|
| [three.js](https://github.com/mrdoob/three.js) (core and the `examples/jsm` add-ons used by the viewer) | r160 | MIT | 2010-2023 Three.js Authors | `vendor/three/` |
| [lil-gui](https://github.com/georgealways/lil-gui) (shipped inside three.js `examples/jsm/libs`) | as in three.js r160 | MIT | George Michael Brower | `vendor/three/examples/jsm/libs/` |
| [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh) | 0.8.3 | MIT | 2018 Garrett Johnson | `vendor/three-mesh-bvh/` |
| [geotiff.js](https://github.com/geotiffjs/geotiff.js) | 2.x browser build | MIT | 2015 EOX IT Services GmbH | `vendor/geotiff/` |
| [mp4-muxer](https://github.com/Vanilagy/mp4-muxer) | ESM build | MIT | 2023 Vanilagy | `vendor/mp4-muxer/` |

All of them are distributed under the MIT License:

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Data imported with `planx_3d_city.import_osm_bbox` comes from OpenStreetMap,
© OpenStreetMap contributors, available under the Open Database License (ODbL).
Credit OpenStreetMap when you publish a scene built from it.
