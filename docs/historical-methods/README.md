# Πώς ελέγχαμε τις τιμές · Historical price checks

Το Καλάθι Τιμών σταμάτησε τις ενημερώσεις από το PosoKanei στις 7 Δεκεμβρίου 2026. Η τελευταία έκδοση του ωριαίου συστήματος αντλούσε τις δημοσιευμένες τιμές από το PosoKanei. Σε παλαιότερο στάδιο χρησιμοποιήσαμε επίσης επιβεβαιωμένες τιμές καταστημάτων για ορισμένες μερικές ενημερώσεις. Τα παραδείγματα εδώ χρησιμοποιούν επινοημένα προϊόντα και τιμές και εκτελούνται τοπικά. [Ανακοίνωση παύσης](../../README.md)

## How we checked catalogue pages

The full refresh first tried a direct PosoKanei download. The later Firefox fallback could also produce a full catalogue. Separate checks in regular Chromium and Firefox examined individual category pages. For each page we compared the requested and returned page numbers, tracked product IDs across pages, and checked for positive Greek retailer prices. A single product could have offers from several retailers. Counting rows alone could therefore miss a repeated product or a missing retailer price.

For example, the saved Chromium check for hair colour on 4 December recorded four pages, **123 distinct products** and **772 distinct priced product–retailer pairs**. It found no duplicate IDs or duplicate priced pairs within that category. That observation covered one category at one point in time. The scheduled runner also kept private, per-attempt records of the collection stage and failure, where applicable.

## How we checked a price dispute

Two different prices can carry the same source timestamp. The exact-pack audit started with a reviewed match for the retailer and item. It checked pack quantity, unit and pack structure alongside identifiers where available. A single 500 g bag and a pair of 250 g bags can weigh the same and have different prices. For checks requiring multiple pickup locations, a disagreement between locations left the price unresolved. The online and weekly-offer checks had their own conditions. An unresolved observation was insufficient for a verified change.

Some earlier partial updates used verified retailer observations. Under the later PosoKanei-only policy, the full refresh used the price in the latest complete PosoKanei response, including a revision carrying the same source timestamp. Retailer-site observations then served as a separate comparison. [Historical published-source policy](../../DEPLOYMENT.md#published-price-source)

## How we determined the AB price for one pack

The AB retailer preview checked the amount a shopper could pay for **one pack without a loyalty account**. A lower displayed amount qualified when the published terms supported that amount for a single pack on the observation date in Greece. A members-only or multibuy promotion could leave the regular single-pack price in effect. When the terms and the displayed amount could not be reconciled, the check returned an unknown price.

## Run the offline examples

From the repository root, with Python 3.10 or later and Europe/Athens time-zone data available:

```sh
python3 docs/historical-methods/test_examples.py -v
```

The examples use invented identifiers, prices, dates and branch names. They cover a repeated page or product, a missing price, a duplicated retailer offer, a change in pack structure, a disagreement between branches, and single-pack promotion eligibility. The page and branch checks illustrate the historical decisions in simplified form. The [AB price calculation](ab_one_pack.py) contains the pricing functions from the original one-pack fix. The examples make no network requests and do not update a catalogue.
