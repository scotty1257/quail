#include "strbuf.hpp"

#include <stdexcept>
#include <utility>

StrBuf::StrBuf() = default;

StrBuf::StrBuf(std::string text) : text_(std::move(text)) {}

StrBuf& StrBuf::append(const std::string& s) {
    text_ += s;
    return *this;
}

StrBuf& StrBuf::insert(std::size_t pos, const std::string& s) {
    if (pos > text_.size()) throw std::out_of_range("StrBuf::insert: position past the end");
    text_.insert(pos, s);
    return *this;
}

StrBuf& StrBuf::erase(std::size_t pos, std::size_t len) {
    if (pos > text_.size()) throw std::out_of_range("StrBuf::erase: position past the end");
    text_.erase(pos, len);
    return *this;
}

std::size_t StrBuf::find(const std::string& needle, std::size_t from) const {
    return text_.find(needle, from);
}

std::size_t StrBuf::replace_all(const std::string& from, const std::string& to) {
    if (from.empty()) return 0;
    std::string out;
    std::size_t count = 0;
    std::size_t start = 0;
    for (std::size_t at = text_.find(from); at != std::string::npos; at = text_.find(from, start)) {
        out.append(text_, start, at - start);
        out += to;
        start = at + from.size();
        count++;
    }
    out.append(text_, start, std::string::npos);
    text_ = std::move(out);
    return count;
}

std::vector<std::string> StrBuf::split(char sep) const {
    std::vector<std::string> parts;
    std::size_t start = 0;
    for (std::size_t at = text_.find(sep); at != std::string::npos; at = text_.find(sep, start)) {
        parts.push_back(text_.substr(start, at - start));
        start = at + 1;
    }
    parts.push_back(text_.substr(start));
    return parts;
}

StrBuf& StrBuf::to_upper() {
    for (char& c : text_) {
        if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
    }
    return *this;
}

static bool is_space(char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r';
}

StrBuf& StrBuf::trim() {
    std::size_t end = text_.size();
    while (end > 0 && is_space(text_[end - 1])) end--;
    std::size_t start = 0;
    while (start < end && is_space(text_[start])) start++;
    text_ = text_.substr(start, end - start);
    return *this;
}

std::size_t StrBuf::size() const {
    return text_.size();
}

const std::string& StrBuf::str() const {
    return text_;
}
