from __future__ import annotations

import pytest

import planx_3d_city as px


@pytest.fixture
def wgs84_buildings():
    """Two small buildings near Izmir in WGS84 (one with height, one with floors)."""

    def square(lon, lat, d=0.0001):
        return [[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]]

    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"name": "A", "height": 21.0},
                "geometry": {"type": "Polygon", "coordinates": square(27.1400, 38.4200)},
            },
            {
                "type": "Feature",
                "properties": {"name": "B", "building:levels": "4"},
                "geometry": {"type": "Polygon", "coordinates": square(27.1405, 38.4203)},
            },
        ],
    }


@pytest.fixture
def wgs84_roads():
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"highway": "residential"},
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[27.1398, 38.4199], [27.1410, 38.4199]],
                },
            },
        ],
    }


@pytest.fixture(scope="session")
def sample_scene():
    return px.sample_scene()
