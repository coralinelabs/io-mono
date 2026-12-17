// One calendar for the public homepage. The first entry is also the static
// homepage and the fallback if a day's page is missing from a deployment.
const copernicus = "Terrain produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA. All rights reserved.";
const scans = '<a href="https://polyhaven.com/">Poly Haven</a>';
const plants = '<a href="https://www.blendkit.com/asset-gallery-detail/c7b6fdeb-38a3-4b3c-8373-5e1062d8b5ea/">EB Adventure Photoscans</a>';
export const mapCredit = (file: string) =>
  `<a download href="./places/${file}">Adapted map data</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, licensed under <a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL 1.0</a>.`;

export const places = [
  {
    slug: "mont-saint-michel", name: "Mont-Saint-Michel",
    map: "stone.json",
    credits: [
      "The tide has come in around the ramparts. At dusk the abbey windows cast long reflections across the bay.",
      `Surface scans from ${scans}. Trees by ${plants}.`,
      `Terrain and elevations © IGN, LiDAR HD, <a href="https://www.etalab.gouv.fr/licence-ouverte-open-licence/">Licence Ouverte 2.0</a>, retrieved 16 December 2026.`,
    ],
  },
  {
    slug: "great-wall", name: "Jinshanling",
    map: "jinshanling-osm.json",
    credits: [
      "The Great Wall winds west from Dajinshan to Xiaojinshan. At dusk, a lamp catches the edge of the archway.",
      `Stone and skies from ${scans}. Trees and undergrowth from <a href="https://www.blendkit.com/">Blendkit</a>.`,
      copernicus,
    ],
  },
  { slug: "crossing", name: "Golden Gate" },
  {
    slug: "landwasser", name: "Landwasser Viaduct",
    map: "alignment.geojson",
    credits: [
      "A train rounds the bend at Filisur. Far below the arches, a footbridge crosses the river.",
      `Terrain derived from © swisstopo. Plants by ${plants}. Surface scans from ${scans}.`,
    ],
  },
] as const;

export type Place = typeof places[number];

const launch = Date.UTC(2026, 11, 17);
export function placeAt(time: number): Place {
  const day = Math.floor((time - launch) / 86_400_000);
  return places[((day % places.length) + places.length) % places.length];
}

// Only /home and /org have public routes. Other editions of / are internal.
export function homepageFile(place: Place): string {
  return place.slug === places[0].slug ? "/home/index.html" : `/scenes/${place.slug}.html`;
}
