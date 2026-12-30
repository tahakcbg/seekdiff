#pragma once
#include <boost/beast/http.hpp>
#include <cstdint>
#include <ctime>
#include <string>

namespace sd {
namespace http = boost::beast::http;
using Num = std::int64_t;
using Request = http::request<http::empty_body>;

struct Selection {
    int status;
    Num offset = 0, length = 0;
};
struct Range {
    std::string label;
    Selection result;
};
Range parse_range(std::string_view value, Num size);
std::string http_date(time_t t);
Selection select(const Request &req, const Range &range, const std::string &tag, time_t modified,
                 Num size);
}
