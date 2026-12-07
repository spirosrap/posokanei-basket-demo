"""Offline excerpts from the historical AB single-pack price check (75e8e2f).

Copyright (c) 2026 Spiros. MIT license, see ../../LICENSE.
"""


import re
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from zoneinfo import ZoneInfo


class SourceUnavailable(RuntimeError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


def _price_cents(value: object) -> int:
    try:
        price = Decimal(str(value))
    except (InvalidOperation, ValueError) as exc:
        raise SourceUnavailable("Retailer price was invalid") from exc
    cents = price * 100
    if not price.is_finite() or price <= 0 or price > 10_000 or cents != cents.to_integral_value():
        raise SourceUnavailable("Retailer price was outside the accepted range or precision")
    return int(cents)


def _one_pack_price(price: dict, promotions: list, observed_at: str) -> int | None:
    base = _price_cents(price.get("value"))
    strike = price.get("showStrikethroughPrice")
    label = price.get("discountedPriceFormatted")
    if label is None:
        return base if strike is False else None
    if not isinstance(label, str):
        return None
    amount = re.fullmatch(r"€\s*((?:\d{1,3}(?:\.\d{3})+|\d+),\d{2})", label.strip())
    if not amount:
        return None
    displayed = int(amount[1].replace(".", "").replace(",", ""))
    if displayed == base:
        return base
    if not 0 < displayed < base or not promotions:
        return None

    # The crossed-out amount is a base price. The lower display price can also
    # belong to a member or multi-buy offer, so check the terms for one pack.
    observed = datetime.fromisoformat(observed_at.replace("Z", "+00:00"))
    today = observed.astimezone(ZoneInfo("Europe/Athens")).date()
    unverified = False
    for promo in promotions:
        if promo.get("toDisplay") is False:
            continue
        try:
            if promo.get("fromDate") and datetime.strptime(promo["fromDate"], "%d/%m/%y").date() > today:
                continue
            if promo.get("toDate") and datetime.strptime(promo["toDate"], "%d/%m/%y").date() < today:
                continue
        except (TypeError, ValueError):
            unverified = True
            continue
        if (promo.get("redemptionLevel") == "MEMBER" or promo.get("memberAccountId")
                or (promo.get("qualifyingCount") or 0) > 1 or promo.get("freeCount")
                or promo.get("points") or promo.get("priceToBurn")):
            continue
        unverified = True
        if (promo.get("toDisplay") is not True or promo.get("redemptionLevel") != "MASS"
                or promo.get("qualifyingCount") != 1 or promo.get("restrictionType")):
            continue
        if promo.get("promotionTypeCode") == "BuyXGetPercentageOffAllProductsPromotion":
            rate = promo.get("percentageDiscount")
            if isinstance(rate, (int, float)) and 0 < rate <= 100:
                payable = Decimal(base) * (1 - Decimal(str(rate)) / 100)
                if displayed == payable.quantize(Decimal(1), rounding=ROUND_HALF_UP):
                    return displayed
        # AB also describes cash savings in its customer-facing one-item terms.
        saving = re.fullmatch(r"Προσφορά για όλους:\s*Κερδίζεις\s+(\d+(?:[,.]\d{1,2})?)\s*€\s+με κάθε προϊόν",
                              promo.get("simplePromotionMessage") or "", re.IGNORECASE)
        if saving and base - _price_cents(saving[1].replace(",", ".")) == displayed:
            return displayed
    # Use the regular price only when every reduction was explicitly conditional or inactive.
    return None if unverified else base
